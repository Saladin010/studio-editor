// Unit tests for pure assembly geometry math and bridge command validation.
// Runs against tsc-emitted sources in test/.build via:
//   npm test
import assert from 'node:assert/strict';

import { Asset, BoundingBox, Entity, Mat4, Vec3 } from 'playcanvas';

import {
    approximateCroppedLocalBound,
    computeDockedTransform,
    computeDoorwayHotspotPair,
    computeLevelFloorTransform,
    computeLocalMetricDimensions,
    computeMetricScaleTransform,
    computeWorldAabbFromLocal,
    computeWorldAabbFromTransform,
    computeWrapperLocalBound,
    detectWallContacts
} from './.build/src/bridge/assembly-geometry.js';
import { isEmbedMode, validCommand } from './.build/src/bridge/bridge-validation.js';
import {
    FurnitureElement,
    buildFurnitureSpawnTransform,
    computeFurnitureFloorOffsetY,
    computeFurnitureWorldBounds
} from './.build/src/bridge/furniture-manager.js';
import { GlbModelElement } from './.build/src/bridge/glb-model.js';

const approxEqual = (actual, expected, eps = 1e-3, label = '') => {
    assert.ok(
        Math.abs(actual - expected) <= eps,
        `${label ? `${label}: ` : ''}expected ${actual} ≈ ${expected} (±${eps})`
    );
};

const checks = {
    async 'nested GLB wrapper-local bounds avoid double-transform under non-identity transform'() {
        // Simulate loadGlbEntityOnApp: wrapper starts at identity while child mesh node has nested offset
        const wrapper = new Entity('wrapper');
        const child = new Entity('nestedMesh');
        child.setLocalPosition(1, 0.5, -2);
        child.setLocalEulerAngles(0, 90, 0);
        wrapper.addChild(child);

        // Box vertices in child local space: x in [0, 2], y in [0, 3], z in [0, 1]
        const positions = new Float32Array([
            0, 0, 0,
            2, 0, 0,
            0, 3, 0,
            2, 3, 1
        ]);

        const invWrapper = wrapper.getWorldTransform().clone().invert();
        const relMat = new Mat4().mul2(invWrapper, child.getWorldTransform());
        const rawLocal = computeWrapperLocalBound([{ positions, relMat }], null);

        // Rotating +90 deg around Y maps local +X -> -Z, local +Z -> +X, then translated by (1, 0.5, -2):
        // x in [1, 2], y in [0.5, 3.5], z in [-4, -2]
        approxEqual(rawLocal.min[0], 1, 1e-4, 'rawLocal.minX');
        approxEqual(rawLocal.max[0], 2, 1e-4, 'rawLocal.maxX');
        approxEqual(rawLocal.min[1], 0.5, 1e-4, 'rawLocal.minY');
        approxEqual(rawLocal.max[1], 3.5, 1e-4, 'rawLocal.maxY');
        approxEqual(rawLocal.min[2], -4, 1e-4, 'rawLocal.minZ');
        approxEqual(rawLocal.max[2], -2, 1e-4, 'rawLocal.maxZ');

        // Apply non-identity wrapper transform (no double transform)
        wrapper.setLocalPosition(10, 0, 5);
        wrapper.setLocalEulerAngles(0, 0, 0);
        wrapper.setLocalScale(2, 1, 3);
        const worldAabb = computeWorldAabbFromLocal(rawLocal.min, rawLocal.max, wrapper.getWorldTransform());

        approxEqual(worldAabb.min[0], 12, 1e-4, 'world.minX');
        approxEqual(worldAabb.max[0], 14, 1e-4, 'world.maxX');
        approxEqual(worldAabb.min[1], 0.5, 1e-4, 'world.minY');
        approxEqual(worldAabb.max[1], 3.5, 1e-4, 'world.maxY');
        approxEqual(worldAabb.min[2], -7, 1e-4, 'world.minZ');
        approxEqual(worldAabb.max[2], -1, 1e-4, 'world.maxZ');
    },

    async 'computeWrapperLocalBound falls back to mesh aabb when BVH positions are null'() {
        const relMat = new Mat4().setTranslate(2, -1, 3);
        const bound = computeWrapperLocalBound(
            [{ positions: null, relMat, fallbackAabb: { min: [-1, 0, -2], max: [1, 2, 2] } }],
            null
        );
        assert.deepEqual(bound.min, [1, -1, 1]);
        assert.deepEqual(bound.max, [3, 1, 5]);
    },

    async 'computeWrapperLocalBound filters outlier vertices by cropBounds and handles empty crop fallback'() {
        const relMat = new Mat4();
        const positions = new Float32Array([
            0, 0, 0,
            3, 2.5, 4,
            50, 50, 50 // floating Meshroom outlier
        ]);
        const raw = computeWrapperLocalBound([{ positions, relMat }], null);
        assert.deepEqual(raw.max, [50, 50, 50]);

        const cropped = computeWrapperLocalBound([{ positions, relMat }], [-1, 5, -1, 3, -1, 5], raw);
        assert.deepEqual(cropped.min, [0, 0, 0]);
        assert.deepEqual(cropped.max, [3, 2.5, 4]);

        // Empty crop fallback (0 vertices inside cropBounds) clamps extent >= 0.05 m per axis
        const emptyCrop = computeWrapperLocalBound(
            [{ positions, relMat }],
            [100, 100.01, 100, 100.01, 100, 100.01],
            raw
        );
        assert.ok(emptyCrop.max[0] - emptyCrop.min[0] >= 0.05 - 1e-6);
        assert.ok(emptyCrop.max[1] - emptyCrop.min[1] >= 0.05 - 1e-6);
        assert.ok(emptyCrop.max[2] - emptyCrop.min[2] >= 0.05 - 1e-6);

        const approx = approximateCroppedLocalBound(raw, [1, 1.01, 2, 4, 0, 3]);
        approxEqual(approx.max[0] - approx.min[0], 0.05, 1e-6, 'clamped min X extent');
        approxEqual(approx.min[1], 2, 1e-6, 'approx minY');
        approxEqual(approx.max[1], 4, 1e-6, 'approx maxY');
    },

    async 'computeLocalMetricDimensions and computeMetricScaleTransform preserve aspect or scale per-axis with Pitch/Roll floor-pin'() {
        const bound = { min: [-2, 0.2, -1.5], max: [2, 3.0, 1.5] }; // 4 x 2.8 x 3
        const dims = computeLocalMetricDimensions(bound, [1.5, 1, 2]);
        assert.deepEqual(dims, { width: 6, depth: 6, height: 2.8 });

        // Aspect-ratio locked edit on Width with prior non-uniform scaleAxes and Pitch/Roll rotation
        const pitchedTransform = {
            position: [1, 0, -2],
            rotationEulerDeg: [12, 35, -8],
            scale: 1,
            scaleAxes: [1.5, 1, 2]
        };
        const leveledPitched = computeLevelFloorTransform(bound, pitchedTransform, 0);
        const beforeAabb = computeWorldAabbFromTransform(bound, leveledPitched);
        approxEqual(beforeAabb.min[1], 0, 1e-3, 'leveled worldMinY');

        // Double width from 6m to 12m with lockAspectRatio = true
        const scaledLocked = computeMetricScaleTransform(bound, leveledPitched, {
            width: 12,
            lockAspectRatio: true
        });
        assert.deepEqual(scaledLocked.scaleAxes, [3, 2, 4]);
        approxEqual(scaledLocked.scale, 3, 1e-4, 'avg scale');
        const afterLockedAabb = computeWorldAabbFromTransform(bound, scaledLocked);
        approxEqual(afterLockedAabb.min[1], 0, 1e-3, 'floor-pinned after locked scale with pitch/roll');

        // Unlocked per-axis edit (set Depth = 9m on 3m base -> sz = 3) while keeping non-zero floor pinned
        const elevated = { ...leveledPitched, position: [1, 2.5, -2] };
        const elevatedMinY = computeWorldAabbFromTransform(bound, elevated).min[1];
        const scaledUnlocked = computeMetricScaleTransform(bound, elevated, {
            depth: 9,
            lockAspectRatio: false
        });
        assert.deepEqual(scaledUnlocked.scaleAxes, [1.5, 1, 3]);
        const afterUnlockedMinY = computeWorldAabbFromTransform(bound, scaledUnlocked).min[1];
        approxEqual(afterUnlockedMinY, elevatedMinY, 1e-3, 'non-zero oldWorldMinY preserved');
    },

    async 'computeDockedTransform docks N/S/E/W with Start/Center/End alignment, offsetCm, and nonOrthogonalWarning'() {
        const box3x3 = { min: [-1.5, 0.5, -1.5], max: [1.5, 3.5, 1.5] }; // 3x3x3
        const box2x4 = { min: [-1, -1, -2], max: [1, 2, 2] }; // 2x3x4
        const targetT = { position: [0, -0.5, 0], rotationEulerDeg: [0, 0, 0], scale: 1 };
        const sourceT = { position: [10, 5, 10], rotationEulerDeg: [0, 0, 0], scale: 1 };

        // East (+X), Center, -10 cm overlap
        const east = computeDockedTransform(box2x4, sourceT, box3x3, targetT, {
            side: 'east',
            alignment: 'center',
            offsetCm: -10
        });
        assert.equal(east.nonOrthogonalWarning, false);
        const eastAabb = computeWorldAabbFromTransform(box2x4, east.transform);
        approxEqual(eastAabb.min[0], 1.4, 1e-3, 'east overlap minX');
        approxEqual(eastAabb.min[1], 0, 1e-3, 'docked worldMinY = 0');
        approxEqual((eastAabb.min[2] + eastAabb.max[2]) * 0.5, 0, 1e-3, 'east center Z');

        // West (-X), Start, +20 cm gap
        const west = computeDockedTransform(box2x4, sourceT, box3x3, targetT, {
            side: 'west',
            alignment: 'start',
            offsetCm: 20
        });
        const westAabb = computeWorldAabbFromTransform(box2x4, west.transform);
        approxEqual(westAabb.max[0], -1.7, 1e-3, 'west gap maxX');
        approxEqual(westAabb.min[2], -1.5, 1e-3, 'west start Z');

        // North (-Z), End, 0 cm
        const north = computeDockedTransform(box2x4, sourceT, box3x3, targetT, {
            side: 'north',
            alignment: 'end',
            offsetCm: 0
        });
        const northAabb = computeWorldAabbFromTransform(box2x4, north.transform);
        approxEqual(northAabb.max[2], -1.5, 1e-3, 'north maxZ');
        approxEqual(northAabb.max[0], 1.5, 1e-3, 'north end X');

        // South (+Z), Start, -5 cm
        const south = computeDockedTransform(box2x4, sourceT, box3x3, targetT, {
            side: 'south',
            alignment: 'start',
            offsetCm: -5
        });
        const southAabb = computeWorldAabbFromTransform(box2x4, south.transform);
        approxEqual(southAabb.min[2], 1.45, 1e-3, 'south minZ');
        approxEqual(southAabb.min[0], -1.5, 1e-3, 'south start X');

        // Non-orthogonal yaw warning checks
        const yaw89_8 = computeDockedTransform(
            box2x4,
            { ...sourceT, rotationEulerDeg: [0, 89.8, 0] },
            box3x3,
            targetT,
            { side: 'east', alignment: 'center', offsetCm: 0 }
        );
        assert.equal(yaw89_8.nonOrthogonalWarning, false);

        const yaw12 = computeDockedTransform(
            box2x4,
            { ...sourceT, rotationEulerDeg: [0, 12, 0] },
            box3x3,
            targetT,
            { side: 'east', alignment: 'center', offsetCm: 0 }
        );
        assert.equal(yaw12.nonOrthogonalWarning, true);
    },

    async 'computeDoorwayHotspotPair places inward hotspots, flags gap, and clamps < 0.4 m height'() {
        const roomA = { min: [0, 0, 0], max: [4, 3, 4] };
        const roomB = { min: [3.9, 0, 1], max: [7.9, 3, 5] }; // 10cm overlap along X, shared Z in [1, 4]
        const pair = computeDoorwayHotspotPair(roomA, roomB, 0.35, 1.2);
        assert.equal(pair.isTouching, true);
        approxEqual(pair.gapMeters, 0, 1e-4, 'overlapping gap');
        approxEqual(pair.posA[0], 3.65, 1e-4, 'posA inset X');
        approxEqual(pair.posB[0], 4.25, 1e-4, 'posB inset X');
        approxEqual(pair.posA[1], 1.2, 1e-4, 'posA height');
        approxEqual(pair.posA[2], 2.5, 1e-4, 'shared Z midpoint');
        approxEqual(pair.posB[2], 2.5, 1e-4, 'shared Z midpoint B');

        // Distant rooms along Z (gap = 0.8m -> isTouching = false) and < 0.4m room height fallback
        const flatA = { min: [0, 1.0, 0], max: [3, 1.3, 3] }; // height = 0.3m < 0.4m
        const tallB = { min: [0, 0, 3.8], max: [3, 2.8, 6.8] };
        const distant = computeDoorwayHotspotPair(flatA, tallB, 0.35, 1.2);
        assert.equal(distant.isTouching, false);
        approxEqual(distant.gapMeters, 0.8, 1e-4, 'Z gap');
        approxEqual(distant.posA[1], 1.15, 1e-4, '< 0.4m height midpoint');
        approxEqual(distant.posB[1], 1.2, 1e-4, 'tall room default height');
        approxEqual(distant.posA[2], 2.65, 1e-4, 'posA Z inset');
        approxEqual(distant.posB[2], 4.15, 1e-4, 'posB Z inset');
    },

    async 'detectWallContacts detects <= 5cm gap and <= 15cm overlap, ignoring wider gaps/overlaps'() {
        const base = { min: [0, 0, 0], max: [3, 3, 3] };
        const gap4cm = { min: [3.04, 0, 0.5], max: [6.04, 3, 2.5] };
        const gap7cm = { min: [3.07, 0, 0.5], max: [6.07, 3, 2.5] };
        const overlap12cm = { min: [0.5, 0, 2.88], max: [2.5, 3, 5.88] };
        const overlap20cm = { min: [0.5, 0, 2.80], max: [2.5, 3, 5.80] };

        assert.equal(detectWallContacts([base, gap4cm], 0.05, 0.15).length, 1);
        assert.equal(detectWallContacts([base, gap7cm], 0.05, 0.15).length, 0);
        assert.equal(detectWallContacts([base, overlap12cm], 0.05, 0.15).length, 1);
        assert.equal(detectWallContacts([base, overlap20cm], 0.05, 0.15).length, 0);
    },

    async 'validCommand enforces bridge contract rules including scaleAxes nullability and hotspot cap'() {
        assert.equal(
            validCommand('studio:setRoomTransform', {
                instanceId: 'r1',
                transform: { position: [0, 0, 0], rotationEulerDeg: [0, 90, 0], scale: 1, scaleAxes: null }
            }),
            true
        );
        assert.equal(
            validCommand('studio:setRoomTransform', {
                instanceId: 'r1',
                transform: { scaleAxes: [1.5, 0.8, 2.0] }
            }),
            true
        );
        assert.equal(
            validCommand('studio:setRoomTransform', {
                instanceId: 'r1',
                transform: { scaleAxes: [0.005, 1, 1] }
            }),
            false
        );
        assert.equal(
            validCommand('studio:setRoomTransform', {
                instanceId: 'r1',
                transform: { scaleAxes: [1, 101, 1] }
            }),
            false
        );

        assert.equal(
            validCommand('studio:setRoomMetricDimensions', {
                instanceId: 'r1',
                widthMeters: 3.5,
                lockAspectRatio: true
            }),
            true
        );
        assert.equal(
            validCommand('studio:setRoomMetricDimensions', {
                instanceId: 'r1',
                lockAspectRatio: true
            }),
            false
        );
        assert.equal(
            validCommand('studio:setRoomMetricDimensions', {
                instanceId: 'r1',
                widthMeters: 0.01,
                lockAspectRatio: false
            }),
            false
        );

        assert.equal(validCommand('studio:alignFloorY', { levelAll: true, targetFloorY: 0 }), true);
        assert.equal(validCommand('studio:alignFloorY', { instanceId: 'r1' }), true);
        assert.equal(validCommand('studio:alignFloorY', { targetFloorY: 0 }), false);

        assert.equal(
            validCommand('studio:setRoomCropBox', { instanceId: 'r1', bounds: null, commit: true }),
            true
        );

        assert.equal(
            validCommand('studio:dockRoom', {
                instanceId: 'r1',
                targetInstanceId: 'r2',
                side: 'east',
                alignment: 'center',
                offsetCm: -10
            }),
            true
        );
        assert.equal(
            validCommand('studio:dockRoom', {
                instanceId: 'r1',
                targetInstanceId: 'r1',
                side: 'east',
                alignment: 'center',
                offsetCm: 0
            }),
            false
        );
        assert.equal(
            validCommand('studio:dockRoom', {
                instanceId: 'r1',
                targetInstanceId: 'r2',
                side: 'east',
                alignment: 'center',
                offsetCm: 250
            }),
            false
        );

        assert.equal(validCommand('studio:setTopDownMode', { enabled: true }), true);
        assert.equal(validCommand('studio:setTopDownMode', { enabled: 'yes' }), false);

        assert.equal(
            validCommand('studio:computeDoorwayPair', {
                sourceInstanceId: 'r1',
                targetInstanceId: 'r2',
                insetMeters: 0.35,
                heightMeters: 1.2
            }),
            true
        );
        assert.equal(
            validCommand('studio:computeDoorwayPair', {
                sourceInstanceId: 'r1',
                targetInstanceId: 'r1'
            }),
            false
        );

        const makeHotspot = (i) => ({
            id: `hs_${i}`,
            sourceInstanceId: 'r1',
            targetInstanceId: 'r2',
            label: 'Door',
            position: [1, 1.2, 0]
        });
        assert.equal(
            validCommand('studio:setAssemblyHotspots', {
                hotspots: Array.from({ length: 200 }, (_, i) => makeHotspot(i))
            }),
            true
        );
        assert.equal(
            validCommand('studio:setAssemblyHotspots', {
                hotspots: Array.from({ length: 201 }, (_, i) => makeHotspot(i))
            }),
            false
        );
    },

    async 'furniture floor-snap yOffset = -bound.min.y, world-space bounds, and GlbModelElement.getFloorY()'() {
        const sofaLocalBound = { min: [-1.1, -0.35, -0.45], max: [1.1, 0.55, 0.45] };
        const floorOffsetY = computeFurnitureFloorOffsetY(sofaLocalBound);
        approxEqual(floorOffsetY, 0.35, 1e-6, 'floorOffsetY = -bound.min.y');

        const spawn = buildFurnitureSpawnTransform(2.5, 1.2, -1.5, null);
        assert.deepEqual(spawn.position, [2.5, 1.2, -1.5]);
        assert.deepEqual(spawn.rotationEulerDeg, [0, 0, 0]);
        assert.equal(spawn.scale, 1);

        const worldBounds = computeFurnitureWorldBounds(sofaLocalBound, floorOffsetY, {
            position: [2.5, 1.2, -1.5],
            rotationEulerDeg: [0, 90, 0],
            scale: 1,
            scaleAxes: [1, 2, 1]
        });
        approxEqual(worldBounds.min[1], 1.2, 1e-4, 'bottom sits exactly at floorY=1.2');
        approxEqual(worldBounds.max[1], 3.0, 1e-4, 'height scaled by 2 => 0.9*2=1.8 above 1.2');

        // Verify GlbModelElement.getFloorY() computes world-space minimum Y after room transform
        const roomBound = new BoundingBox(new Vec3(0, 1.0, 0), new Vec3(2, 1.5, 2)); // local y in [-0.5, 2.5]
        const roomEntity = new Entity('room');
        roomEntity.setLocalPosition(3, 1.25, -4);
        const dummyAsset = new Asset('room.glb', 'container', { url: 'https://r2.example.com/room.glb' });
        const roomModel = new GlbModelElement(dummyAsset, roomEntity, 'room-1', 'Living', {
            rawLocalBound: roomBound,
            meshRelativeMatrices: new Map()
        });
        approxEqual(roomModel.getFloorY(), 0.75, 1e-4, 'room getFloorY() = 1.25 + (-0.5)');

        // Verify FurnitureElement floorLocked XZ lock, manual Y unlock, and snapToFloor
        const furnEntity = new Entity('furniture:f1');
        const pivotNode = new Entity('furniturePivotNode');
        pivotNode.setLocalPosition(0, floorOffsetY, 0);
        furnEntity.addChild(pivotNode);

        let movedCount = 0;
        const furnEl = new FurnitureElement({
            asset: dummyAsset,
            entity: furnEntity,
            pivotNode,
            instanceId: 'f1',
            furnitureAssetId: 'asset-1',
            roomInstanceId: 'room-1',
            label: 'Sofa',
            localBounds: sofaLocalBound,
            floorOffsetY,
            floorSnappedY: roomModel.getFloorY(),
            floorLocked: true,
            visible: true,
            getRoomFloorY: () => roomModel.getFloorY(),
            onTransformMoving: () => {
                movedCount++;
            },
            onDisposeAsset: () => {}
        });

        furnEl.setTransformDto(spawn, true);
        // Gizmo drag attempting to raise Y while floorLocked=true must lock Y to room floor
        furnEl.move(new Vec3(4.0, 9.9, -2.0));
        approxEqual(furnEl.entity.getLocalPosition().x, 4.0, 1e-4, 'XZ move X');
        approxEqual(furnEl.entity.getLocalPosition().y, 0.75, 1e-4, 'floorLocked clamps Y to roomFloorY');
        approxEqual(furnEl.entity.getLocalPosition().z, -2.0, 1e-4, 'XZ move Z');
        assert.equal(movedCount, 1);

        // Unlocking Y manually allows custom Y
        furnEl.setTransformDto({ position: [4.0, 1.85, -2.0] }, false);
        assert.equal(furnEl.floorLocked, false);
        approxEqual(furnEl.entity.getLocalPosition().y, 1.85, 1e-4, 'unlocked manual Y');

        // Re-snapping resets Y to room floor and re-enables floorLocked
        const snapped = furnEl.snapToFloor(roomModel.getFloorY());
        assert.equal(furnEl.floorLocked, true);
        approxEqual(snapped.position[1], 0.75, 1e-4, 'snapToFloor resets Y');
    },

    async 'validCommand enforces all 7 outbound furniture bridge contracts and <= 60 cap'() {
        const makeFurniture = (i) => ({
            instanceId: `furn_${i}`,
            furnitureAssetId: '00000000-0000-0000-0000-000000000010',
            roomInstanceId: 'room_1',
            signedModelUrl: 'https://r2.example.com/tenants/t1/furniture/a1/model.glb',
            transform: { position: [0, 0, 0], rotationEulerDeg: [0, 90, 0], scale: 1 },
            label: 'Sofa'
        });

        assert.equal(
            validCommand('studio:loadStagedFurniture', {
                items: Array.from({ length: 60 }, (_, i) => makeFurniture(i))
            }),
            true
        );
        assert.equal(
            validCommand('studio:loadStagedFurniture', {
                items: Array.from({ length: 61 }, (_, i) => makeFurniture(i))
            }),
            false
        );
        assert.equal(
            validCommand('studio:loadStagedFurniture', {
                items: [{ ...makeFurniture(1), signedModelUrl: 'http://insecure.example.com/sofa.glb' }]
            }),
            false
        );
        assert.equal(
            validCommand('studio:loadStagedFurniture', {
                items: [{ ...makeFurniture(1), instanceId: 'x'.repeat(65) }]
            }),
            false
        );

        assert.equal(validCommand('studio:addFurniture', makeFurniture(1)), true);
        assert.equal(
            validCommand('studio:addFurniture', {
                instanceId: 'furn_new',
                furnitureAssetId: 'asset_1',
                roomInstanceId: 'room_1',
                signedModelUrl: 'https://r2.example.com/sofa.glb',
                select: true,
                focus: false
            }),
            true
        );
        assert.equal(
            validCommand('studio:addFurniture', {
                instanceId: 'furn_new',
                furnitureAssetId: '',
                roomInstanceId: 'room_1',
                signedModelUrl: 'https://r2.example.com/sofa.glb'
            }),
            false
        );

        assert.equal(
            validCommand('studio:updateFurnitureTransform', {
                instanceId: 'furn_1',
                transform: { position: [1, 0.5, 2], rotationEulerDeg: [0, 45, 0], scale: 1.2 },
                floorLocked: false
            }),
            true
        );
        assert.equal(
            validCommand('studio:updateFurnitureTransform', {
                instanceId: 'furn_1',
                transform: { scaleAxes: [0.001, 1, 1] }
            }),
            false
        );

        assert.equal(validCommand('studio:removeFurniture', { instanceId: 'furn_1' }), true);
        assert.equal(validCommand('studio:removeFurniture', { instanceId: '' }), false);

        assert.equal(validCommand('studio:selectFurniture', { instanceId: 'furn_1', focus: true }), true);
        assert.equal(validCommand('studio:selectFurniture', { instanceId: null }), true);
        assert.equal(validCommand('studio:selectFurniture', { instanceId: 'furn_1', focus: 'yes' }), false);

        assert.equal(validCommand('studio:snapFurnitureToFloor', { instanceId: 'furn_1' }), true);
        assert.equal(validCommand('studio:snapFurnitureToFloor', {}), false);

        assert.equal(validCommand('studio:setFurnitureVisible', { visible: true }), true);
        assert.equal(validCommand('studio:setFurnitureVisible', { visible: false }), true);
        assert.equal(validCommand('studio:setFurnitureVisible', { visible: 'true' }), false);
    },

    async 'isEmbedMode and new camera/grid bridge commands validate strictly'() {
        assert.equal(isEmbedMode('?embed=1'), true);
        assert.equal(isEmbedMode('embed=true'), true);
        assert.equal(isEmbedMode('?foo=bar&embed=TRUE'), true);
        assert.equal(isEmbedMode(new URLSearchParams('embed=1')), true);
        assert.equal(isEmbedMode(new URLSearchParams('embed=true')), true);
        assert.equal(isEmbedMode('?embed=0'), false);
        assert.equal(isEmbedMode('?embed=false'), false);
        assert.equal(isEmbedMode('?foo=bar'), false);
        assert.equal(isEmbedMode(''), false);
        assert.equal(isEmbedMode(null), false);

        assert.equal(validCommand('studio:focusActiveRoom', {}), true);
        assert.equal(validCommand('studio:focusActiveRoom', { extra: 1 }), false);

        assert.equal(validCommand('studio:focusAllRooms', {}), true);
        assert.equal(validCommand('studio:focusAllRooms', { instanceId: 'r1' }), false);

        assert.equal(validCommand('studio:setGridVisible', { visible: true }), true);
        assert.equal(validCommand('studio:setGridVisible', { visible: false }), true);
        assert.equal(validCommand('studio:setGridVisible', {}), false);
        assert.equal(validCommand('studio:setGridVisible', { visible: 'true' }), false);
    }
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
    try {
        await check();
        console.log(`ok   ${name}`);
    } catch (error) {
        failed++;
        console.log(`FAIL ${name}\n${error.stack}\n`);
    }
}
const total = Object.keys(checks).length;
console.log(failed ? `\n${failed} of ${total} failed` : `\n${total} passed`);
process.exit(failed ? 1 : 0);
