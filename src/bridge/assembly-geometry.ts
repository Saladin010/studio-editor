import { Mat4, Quat, Vec3 } from 'playcanvas';

export type Vec3Tuple = [number, number, number];
export type ScaleAxesTuple = [number, number, number];
export type CropBoxTuple = [number, number, number, number, number, number];
export type DockSide = 'north' | 'south' | 'east' | 'west';
export type DockAlignment = 'start' | 'center' | 'end';

export interface AabbMinMax {
    min: Vec3Tuple;
    max: Vec3Tuple;
}

export interface RoomTransformLike {
    position: Vec3Tuple;
    rotationEulerDeg: Vec3Tuple;
    scale: number;
    scaleAxes?: ScaleAxesTuple | null;
}

export interface ResolvedRoomTransform {
    position: Vec3Tuple;
    rotationEulerDeg: Vec3Tuple;
    scale: number;
    scaleAxes: ScaleAxesTuple;
}

export interface MetricDimensions {
    width: number;
    depth: number;
    height: number;
}

export interface MeshBoundSource {
    positions: Float32Array | null;
    relMat: Mat4;
    fallbackAabb?: AabbMinMax | null;
}

export interface ContactEdge {
    x1: number;
    z1: number;
    x2: number;
    z2: number;
}

export interface DoorwayHotspotPair {
    posA: Vec3Tuple;
    posB: Vec3Tuple;
    gapMeters: number;
    isTouching: boolean;
}

export const MIN_SCALE_AXIS = 0.01;
export const MAX_SCALE_AXIS = 100;
export const MIN_BOUND_EXTENT = 0.05;

const scratchMat = new Mat4();
const scratchQuat = new Quat();
const scratchPos = new Vec3();
const scratchScale = new Vec3();
const scratchCorner = new Vec3();
const scratchTransformed = new Vec3();

export const round4 = (n: number): number => Math.round(n * 10000) / 10000;

export const clampScaleAxis = (v: number): number => {
    if (!Number.isFinite(v)) return 1;
    return Math.max(MIN_SCALE_AXIS, Math.min(MAX_SCALE_AXIS, v));
};

export const resolveScaleAxes = (transform: Pick<RoomTransformLike, 'scale' | 'scaleAxes'>): ScaleAxesTuple => {
    const axes = transform.scaleAxes;
    if (
        Array.isArray(axes) &&
        axes.length === 3 &&
        axes.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
    ) {
        return [clampScaleAxis(axes[0]), clampScaleAxis(axes[1]), clampScaleAxis(axes[2])];
    }
    const uniform = clampScaleAxis(typeof transform.scale === 'number' && transform.scale > 0 ? transform.scale : 1);
    return [uniform, uniform, uniform];
};

const composeTransformMat4 = (transform: RoomTransformLike, outMat: Mat4): Mat4 => {
    const [px, py, pz] = transform.position;
    const [rx, ry, rz] = transform.rotationEulerDeg;
    const [sx, sy, sz] = resolveScaleAxes(transform);
    scratchPos.set(px, py, pz);
    scratchQuat.setFromEulerAngles(rx, ry, rz);
    scratchScale.set(sx, sy, sz);
    return outMat.setTRS(scratchPos, scratchQuat, scratchScale);
};

const enforceMinExtent = (minVal: number, maxVal: number, minExtent = MIN_BOUND_EXTENT): [number, number] => {
    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
        return [-minExtent * 0.5, minExtent * 0.5];
    }
    const lo = Math.min(minVal, maxVal);
    const hi = Math.max(minVal, maxVal);
    if (hi - lo >= minExtent) {
        return [lo, hi];
    }
    const mid = (lo + hi) * 0.5;
    return [mid - minExtent * 0.5, mid + minExtent * 0.5];
};

/**
 * Projects all 8 corners of a local-space AABB through `worldMat4` in O(1).
 */
export const computeWorldAabbFromLocal = (localMin: Vec3Tuple, localMax: Vec3Tuple, worldMat4: Mat4): AabbMinMax => {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < 8; i++) {
        scratchCorner.set(
            i & 1 ? localMax[0] : localMin[0],
            i & 2 ? localMax[1] : localMin[1],
            i & 4 ? localMax[2] : localMin[2]
        );
        worldMat4.transformPoint(scratchCorner, scratchTransformed);
        if (scratchTransformed.x < minX) minX = scratchTransformed.x;
        if (scratchTransformed.y < minY) minY = scratchTransformed.y;
        if (scratchTransformed.z < minZ) minZ = scratchTransformed.z;
        if (scratchTransformed.x > maxX) maxX = scratchTransformed.x;
        if (scratchTransformed.y > maxY) maxY = scratchTransformed.y;
        if (scratchTransformed.z > maxZ) maxZ = scratchTransformed.z;
    }

    return {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ]
    };
};

/**
 * Computes a room's World AABB from its local bound and RoomTransformDto in O(1).
 */
export const computeWorldAabbFromTransform = (localBound: AabbMinMax, transform: RoomTransformLike): AabbMinMax => {
    composeTransformMat4(transform, scratchMat);
    return computeWorldAabbFromLocal(localBound.min, localBound.max, scratchMat);
};

/**
 * Approximates a cropped local bound in O(1) as `rawLocalBound ∩ cropBounds`,
 * clamped to at least 0.05 m per axis so division by zero cannot occur.
 */
export const approximateCroppedLocalBound = (rawBound: AabbMinMax, cropBounds: CropBoxTuple | null): AabbMinMax => {
    if (!cropBounds) {
        return {
            min: [...rawBound.min] as Vec3Tuple,
            max: [...rawBound.max] as Vec3Tuple
        };
    }

    const cMinX = Math.min(cropBounds[0], cropBounds[1]);
    const cMaxX = Math.max(cropBounds[0], cropBounds[1]);
    const cMinY = Math.min(cropBounds[2], cropBounds[3]);
    const cMaxY = Math.max(cropBounds[2], cropBounds[3]);
    const cMinZ = Math.min(cropBounds[4], cropBounds[5]);
    const cMaxZ = Math.max(cropBounds[4], cropBounds[5]);

    const iMinX = Math.max(rawBound.min[0], cMinX);
    const iMaxX = Math.min(rawBound.max[0], cMaxX);
    const iMinY = Math.max(rawBound.min[1], cMinY);
    const iMaxY = Math.min(rawBound.max[1], cMaxY);
    const iMinZ = Math.max(rawBound.min[2], cMinZ);
    const iMaxZ = Math.min(rawBound.max[2], cMaxZ);

    const clampAxis = (lo: number, hi: number, cLo: number, cHi: number): [number, number] => {
        if (hi - lo >= MIN_BOUND_EXTENT) {
            return [lo, hi];
        }
        if (lo <= hi) {
            const mid = (lo + hi) * 0.5;
            return [mid - MIN_BOUND_EXTENT * 0.5, mid + MIN_BOUND_EXTENT * 0.5];
        }
        // Disjoint: center at midpoint between raw edge and crop edge clamped to crop box
        const rawMid = Math.max(cLo, Math.min(cHi, (lo + hi) * 0.5));
        return [rawMid - MIN_BOUND_EXTENT * 0.5, rawMid + MIN_BOUND_EXTENT * 0.5];
    };

    const [minX, maxX] = clampAxis(iMinX, iMaxX, cMinX, cMaxX);
    const [minY, maxY] = clampAxis(iMinY, iMaxY, cMinY, cMaxY);
    const [minZ, maxZ] = clampAxis(iMinZ, iMaxZ, cMinZ, cMaxZ);

    return {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ]
    };
};

/**
 * Computes wrapper-local AABB from mesh vertex Float32Arrays transformed by each
 * MeshInstance's cached relative matrix (`inv(wrapperWorld) * miNodeWorld`),
 * optionally filtered by wrapper-local `cropBounds` with zero per-vertex allocations.
 */
export const computeWrapperLocalBound = (
    meshes: readonly MeshBoundSource[],
    cropBounds: CropBoxTuple | null = null,
    rawBoundFallback?: AabbMinMax | null
): AabbMinMax => {
    const hasCrop = cropBounds !== null;
    const cMinX = hasCrop ? Math.min(cropBounds[0], cropBounds[1]) : -Infinity;
    const cMaxX = hasCrop ? Math.max(cropBounds[0], cropBounds[1]) : Infinity;
    const cMinY = hasCrop ? Math.min(cropBounds[2], cropBounds[3]) : -Infinity;
    const cMaxY = hasCrop ? Math.max(cropBounds[2], cropBounds[3]) : Infinity;
    const cMinZ = hasCrop ? Math.min(cropBounds[4], cropBounds[5]) : -Infinity;
    const cMaxZ = hasCrop ? Math.max(cropBounds[4], cropBounds[5]) : Infinity;

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let matchedCount = 0;

    for (let m = 0; m < meshes.length; m++) {
        const { positions, relMat, fallbackAabb } = meshes[m];
        if (positions && positions.length >= 3) {
            const d = relMat.data;
            const m00 = d[0],
                m01 = d[1],
                m02 = d[2];
            const m10 = d[4],
                m11 = d[5],
                m12 = d[6];
            const m20 = d[8],
                m21 = d[9],
                m22 = d[10];
            const m30 = d[12],
                m31 = d[13],
                m32 = d[14];

            const len = positions.length - (positions.length % 3);
            for (let i = 0; i < len; i += 3) {
                const vx = positions[i];
                const vy = positions[i + 1];
                const vz = positions[i + 2];
                const x = m00 * vx + m10 * vy + m20 * vz + m30;
                const y = m01 * vx + m11 * vy + m21 * vz + m31;
                const z = m02 * vx + m12 * vy + m22 * vz + m32;

                if (hasCrop) {
                    if (x < cMinX || x > cMaxX || y < cMinY || y > cMaxY || z < cMinZ || z > cMaxZ) {
                        continue;
                    }
                }

                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (z < minZ) minZ = z;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
                if (z > maxZ) maxZ = z;
                matchedCount++;
            }
        } else if (!hasCrop && fallbackAabb) {
            const worldAabb = computeWorldAabbFromLocal(fallbackAabb.min, fallbackAabb.max, relMat);
            if (worldAabb.min[0] < minX) minX = worldAabb.min[0];
            if (worldAabb.min[1] < minY) minY = worldAabb.min[1];
            if (worldAabb.min[2] < minZ) minZ = worldAabb.min[2];
            if (worldAabb.max[0] > maxX) maxX = worldAabb.max[0];
            if (worldAabb.max[1] > maxY) maxY = worldAabb.max[1];
            if (worldAabb.max[2] > maxZ) maxZ = worldAabb.max[2];
            matchedCount++;
        }
    }

    if (matchedCount === 0) {
        if (hasCrop && rawBoundFallback) {
            return approximateCroppedLocalBound(rawBoundFallback, cropBounds);
        }
        if (rawBoundFallback) {
            return {
                min: [...rawBoundFallback.min] as Vec3Tuple,
                max: [...rawBoundFallback.max] as Vec3Tuple
            };
        }
        return {
            min: [-MIN_BOUND_EXTENT * 0.5, -MIN_BOUND_EXTENT * 0.5, -MIN_BOUND_EXTENT * 0.5],
            max: [MIN_BOUND_EXTENT * 0.5, MIN_BOUND_EXTENT * 0.5, MIN_BOUND_EXTENT * 0.5]
        };
    }

    if (hasCrop) {
        const [eMinX, eMaxX] = enforceMinExtent(minX, maxX);
        const [eMinY, eMaxY] = enforceMinExtent(minY, maxY);
        const [eMinZ, eMaxZ] = enforceMinExtent(minZ, maxZ);
        return {
            min: [eMinX, eMinY, eMinZ],
            max: [eMaxX, eMaxY, eMaxZ]
        };
    }

    return {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ]
    };
};

/**
 * Computes rotation-invariant local metric dimensions (`W = X, D = Z, H = Y`) in meters.
 */
export const computeLocalMetricDimensions = (
    effectiveLocalBound: AabbMinMax,
    scaleAxesOrScale: ScaleAxesTuple | number
): MetricDimensions => {
    const [sx, sy, sz] =
        typeof scaleAxesOrScale === 'number'
            ? resolveScaleAxes({ scale: scaleAxesOrScale })
            : [
                  clampScaleAxis(scaleAxesOrScale[0]),
                  clampScaleAxis(scaleAxesOrScale[1]),
                  clampScaleAxis(scaleAxesOrScale[2])
              ];

    const dx = Math.max(0, effectiveLocalBound.max[0] - effectiveLocalBound.min[0]);
    const dy = Math.max(0, effectiveLocalBound.max[1] - effectiveLocalBound.min[1]);
    const dz = Math.max(0, effectiveLocalBound.max[2] - effectiveLocalBound.min[2]);

    return {
        width: round4(dx * sx),
        depth: round4(dz * sz),
        height: round4(dy * sy)
    };
};

/**
 * Computes the updated transform for metric width/depth/height edits with
 * optional aspect-ratio lock and Pitch/Roll-safe floor-pinned scaling.
 */
export const computeMetricScaleTransform = (
    effectiveLocalBound: AabbMinMax,
    currentTransform: RoomTransformLike,
    target: {
        width?: number;
        depth?: number;
        height?: number;
        lockAspectRatio: boolean;
    }
): ResolvedRoomTransform => {
    const curAxes = resolveScaleAxes(currentTransform);
    const baseX = Math.max(1e-6, effectiveLocalBound.max[0] - effectiveLocalBound.min[0]);
    const baseY = Math.max(1e-6, effectiveLocalBound.max[1] - effectiveLocalBound.min[1]);
    const baseZ = Math.max(1e-6, effectiveLocalBound.max[2] - effectiveLocalBound.min[2]);

    const oldWorldAabb = computeWorldAabbFromTransform(effectiveLocalBound, currentTransform);
    const oldWorldMinY = oldWorldAabb.min[1];
    const pinnedMinY = Math.abs(oldWorldMinY) < 1e-4 ? 0 : oldWorldMinY;

    let nextAxes: ScaleAxesTuple;
    if (target.lockAspectRatio) {
        let k = 1;
        if (typeof target.width === 'number' && Number.isFinite(target.width) && target.width > 0) {
            k = target.width / (baseX * curAxes[0]);
        } else if (typeof target.depth === 'number' && Number.isFinite(target.depth) && target.depth > 0) {
            k = target.depth / (baseZ * curAxes[2]);
        } else if (typeof target.height === 'number' && Number.isFinite(target.height) && target.height > 0) {
            k = target.height / (baseY * curAxes[1]);
        }
        nextAxes = [
            round4(clampScaleAxis(curAxes[0] * k)),
            round4(clampScaleAxis(curAxes[1] * k)),
            round4(clampScaleAxis(curAxes[2] * k))
        ];
    } else {
        const sx =
            typeof target.width === 'number' && Number.isFinite(target.width) && target.width > 0
                ? clampScaleAxis(target.width / baseX)
                : curAxes[0];
        const sy =
            typeof target.height === 'number' && Number.isFinite(target.height) && target.height > 0
                ? clampScaleAxis(target.height / baseY)
                : curAxes[1];
        const sz =
            typeof target.depth === 'number' && Number.isFinite(target.depth) && target.depth > 0
                ? clampScaleAxis(target.depth / baseZ)
                : curAxes[2];
        nextAxes = [round4(sx), round4(sy), round4(sz)];
    }

    const avgScale = round4((nextAxes[0] + nextAxes[1] + nextAxes[2]) / 3);
    const candidate: ResolvedRoomTransform = {
        position: [currentTransform.position[0], currentTransform.position[1], currentTransform.position[2]],
        rotationEulerDeg: [
            round4(currentTransform.rotationEulerDeg[0]),
            round4(currentTransform.rotationEulerDeg[1]),
            round4(currentTransform.rotationEulerDeg[2])
        ],
        scale: avgScale,
        scaleAxes: nextAxes
    };

    const newWorldAabb = computeWorldAabbFromTransform(effectiveLocalBound, candidate);
    const dy = pinnedMinY - newWorldAabb.min[1];
    candidate.position = [
        round4(candidate.position[0]),
        round4(candidate.position[1] + dy),
        round4(candidate.position[2])
    ];

    return candidate;
};

/**
 * Shifts `position.y` so the room's World AABB minimum Y sits at `targetFloorY` (default 0).
 */
export const computeLevelFloorTransform = (
    effectiveLocalBound: AabbMinMax,
    currentTransform: RoomTransformLike,
    targetFloorY = 0
): ResolvedRoomTransform => {
    const scaleAxes = resolveScaleAxes(currentTransform);
    const worldAabb = computeWorldAabbFromTransform(effectiveLocalBound, currentTransform);
    const dy = targetFloorY - worldAabb.min[1];
    return {
        position: [
            round4(currentTransform.position[0]),
            round4(currentTransform.position[1] + dy),
            round4(currentTransform.position[2])
        ],
        rotationEulerDeg: [
            round4(currentTransform.rotationEulerDeg[0]),
            round4(currentTransform.rotationEulerDeg[1]),
            round4(currentTransform.rotationEulerDeg[2])
        ],
        scale: round4((scaleAxes[0] + scaleAxes[1] + scaleAxes[2]) / 3),
        scaleAxes: [round4(scaleAxes[0]), round4(scaleAxes[1]), round4(scaleAxes[2])]
    };
};

const isYawNonOrthogonal = (yawDeg: number): boolean => {
    if (!Number.isFinite(yawDeg)) return false;
    const rem = Math.abs(yawDeg) % 90;
    return Math.min(rem, 90 - rem) > 0.5;
};

/**
 * Docks `source` against `target` by World AABB side (`north=-Z, south=+Z, east=+X, west=-X`),
 * tangential alignment (`start/center/end`), and centimeter offset (`offsetCm`), leveling floor to `Y = 0`.
 */
export const computeDockedTransform = (
    sourceBound: AabbMinMax,
    sourceTransform: RoomTransformLike,
    targetBound: AabbMinMax,
    targetTransform: RoomTransformLike,
    options: {
        side: DockSide;
        alignment: DockAlignment;
        offsetCm: number;
    }
): { transform: ResolvedRoomTransform; nonOrthogonalWarning: boolean } => {
    const sourceAabb = computeWorldAabbFromTransform(sourceBound, sourceTransform);
    const targetAabb = computeWorldAabbFromTransform(targetBound, targetTransform);
    const offsetM = (Number.isFinite(options.offsetCm) ? options.offsetCm : 0) / 100;

    let dx = 0;
    let dz = 0;

    if (options.side === 'east') {
        dx = targetAabb.max[0] + offsetM - sourceAabb.min[0];
    } else if (options.side === 'west') {
        dx = targetAabb.min[0] - offsetM - sourceAabb.max[0];
    } else if (options.side === 'south') {
        dz = targetAabb.max[2] + offsetM - sourceAabb.min[2];
    } else {
        // north (-Z)
        dz = targetAabb.min[2] - offsetM - sourceAabb.max[2];
    }

    if (options.side === 'east' || options.side === 'west') {
        if (options.alignment === 'start') {
            dz = targetAabb.min[2] - sourceAabb.min[2];
        } else if (options.alignment === 'end') {
            dz = targetAabb.max[2] - sourceAabb.max[2];
        } else {
            dz = (targetAabb.min[2] + targetAabb.max[2]) * 0.5 - (sourceAabb.min[2] + sourceAabb.max[2]) * 0.5;
        }
    } else {
        if (options.alignment === 'start') {
            dx = targetAabb.min[0] - sourceAabb.min[0];
        } else if (options.alignment === 'end') {
            dx = targetAabb.max[0] - sourceAabb.max[0];
        } else {
            dx = (targetAabb.min[0] + targetAabb.max[0]) * 0.5 - (sourceAabb.min[0] + sourceAabb.max[0]) * 0.5;
        }
    }

    const dy = -sourceAabb.min[1];
    const scaleAxes = resolveScaleAxes(sourceTransform);
    const nonOrthogonalWarning =
        isYawNonOrthogonal(sourceTransform.rotationEulerDeg[1]) ||
        isYawNonOrthogonal(targetTransform.rotationEulerDeg[1]);

    return {
        transform: {
            position: [
                round4(sourceTransform.position[0] + dx),
                round4(sourceTransform.position[1] + dy),
                round4(sourceTransform.position[2] + dz)
            ],
            rotationEulerDeg: [
                round4(sourceTransform.rotationEulerDeg[0]),
                round4(sourceTransform.rotationEulerDeg[1]),
                round4(sourceTransform.rotationEulerDeg[2])
            ],
            scale: round4((scaleAxes[0] + scaleAxes[1] + scaleAxes[2]) / 3),
            scaleAxes: [round4(scaleAxes[0]), round4(scaleAxes[1]), round4(scaleAxes[2])]
        },
        nonOrthogonalWarning
    };
};

const computeHotspotHeight = (minY: number, maxY: number, defaultHeightMeters: number): number => {
    if (maxY - minY < 0.4) {
        return (minY + maxY) * 0.5;
    }
    return Math.max(minY + 0.2, Math.min(maxY - 0.2, defaultHeightMeters));
};

/**
 * Computes a bidirectional doorway hotspot pair between two room World AABBs at the
 * shared overlap midpoint (or nearest-corner midpoint), inset inward into each room.
 */
export const computeDoorwayHotspotPair = (
    roomA: AabbMinMax,
    roomB: AabbMinMax,
    insetMeters = 0.35,
    defaultHeightMeters = 1.2
): DoorwayHotspotPair => {
    const gapAlongAxis = (aMin: number, aMax: number, bMin: number, bMax: number): number => {
        if (aMax <= bMin) return bMin - aMax;
        if (bMax <= aMin) return aMin - bMax;
        return -(Math.min(aMax, bMax) - Math.max(aMin, bMin));
    };

    const gapX = gapAlongAxis(roomA.min[0], roomA.max[0], roomB.min[0], roomB.max[0]);
    const gapZ = gapAlongAxis(roomA.min[2], roomA.max[2], roomB.min[2], roomB.max[2]);

    const gapMeters = gapX > 0 && gapZ > 0 ? Math.hypot(gapX, gapZ) : Math.max(0, Math.max(gapX, gapZ));
    const isTouching = gapMeters <= 0.5;

    const yA = computeHotspotHeight(roomA.min[1], roomA.max[1], defaultHeightMeters);
    const yB = computeHotspotHeight(roomB.min[1], roomB.max[1], defaultHeightMeters);

    const safeInset = Math.max(0, insetMeters);

    if (gapX >= gapZ) {
        // Facing along X
        const centerAX = (roomA.min[0] + roomA.max[0]) * 0.5;
        const centerBX = (roomB.min[0] + roomB.max[0]) * 0.5;
        const aIsWest = centerAX <= centerBX;
        const wallAX = aIsWest ? roomA.max[0] : roomA.min[0];
        const dirIntoA = aIsWest ? -1 : 1;
        const wallBX = aIsWest ? roomB.min[0] : roomB.max[0];
        const dirIntoB = aIsWest ? 1 : -1;

        const insetA = Math.min(safeInset, Math.max(0, (roomA.max[0] - roomA.min[0]) * 0.5));
        const insetB = Math.min(safeInset, Math.max(0, (roomB.max[0] - roomB.min[0]) * 0.5));

        const zMid = (Math.max(roomA.min[2], roomB.min[2]) + Math.min(roomA.max[2], roomB.max[2])) * 0.5;

        return {
            posA: [round4(wallAX + dirIntoA * insetA), round4(yA), round4(zMid)],
            posB: [round4(wallBX + dirIntoB * insetB), round4(yB), round4(zMid)],
            gapMeters: round4(gapMeters),
            isTouching
        };
    }

    // Facing along Z
    const centerAZ = (roomA.min[2] + roomA.max[2]) * 0.5;
    const centerBZ = (roomB.min[2] + roomB.max[2]) * 0.5;
    const aIsNorth = centerAZ <= centerBZ;
    const wallAZ = aIsNorth ? roomA.max[2] : roomA.min[2];
    const dirIntoA = aIsNorth ? -1 : 1;
    const wallBZ = aIsNorth ? roomB.min[2] : roomB.max[2];
    const dirIntoB = aIsNorth ? 1 : -1;

    const insetA = Math.min(safeInset, Math.max(0, (roomA.max[2] - roomA.min[2]) * 0.5));
    const insetB = Math.min(safeInset, Math.max(0, (roomB.max[2] - roomB.min[2]) * 0.5));

    const xMid = (Math.max(roomA.min[0], roomB.min[0]) + Math.min(roomA.max[0], roomB.max[0])) * 0.5;

    return {
        posA: [round4(xMid), round4(yA), round4(wallAZ + dirIntoA * insetA)],
        posB: [round4(xMid), round4(yB), round4(wallBZ + dirIntoB * insetB)],
        gapMeters: round4(gapMeters),
        isTouching
    };
};

/**
 * Detects facing wall contact segments across visible room World AABBs within
 * `[ -maxOverlapMeters, maxGapMeters ]` for 2D green contact highlighting.
 */
export const detectWallContacts = (
    roomBoxes: readonly AabbMinMax[],
    maxGapMeters = 0.05,
    maxOverlapMeters = 0.15
): ContactEdge[] => {
    const edges: ContactEdge[] = [];
    const tol = 1e-6;

    for (let i = 0; i < roomBoxes.length; i++) {
        const a = roomBoxes[i];
        for (let j = i + 1; j < roomBoxes.length; j++) {
            const b = roomBoxes[j];

            // X-facing walls (overlap along Z)
            const z1 = Math.max(a.min[2], b.min[2]);
            const z2 = Math.min(a.max[2], b.max[2]);
            if (z2 - z1 > 1e-4) {
                const aCenterX = (a.min[0] + a.max[0]) * 0.5;
                const bCenterX = (b.min[0] + b.max[0]) * 0.5;
                if (aCenterX <= bCenterX) {
                    const gap = b.min[0] - a.max[0];
                    if (gap >= -maxOverlapMeters - tol && gap <= maxGapMeters + tol) {
                        const x = (a.max[0] + b.min[0]) * 0.5;
                        edges.push({ x1: x, z1, x2: x, z2 });
                    }
                } else {
                    const gap = a.min[0] - b.max[0];
                    if (gap >= -maxOverlapMeters - tol && gap <= maxGapMeters + tol) {
                        const x = (b.max[0] + a.min[0]) * 0.5;
                        edges.push({ x1: x, z1, x2: x, z2 });
                    }
                }
            }

            // Z-facing walls (overlap along X)
            const x1 = Math.max(a.min[0], b.min[0]);
            const x2 = Math.min(a.max[0], b.max[0]);
            if (x2 - x1 > 1e-4) {
                const aCenterZ = (a.min[2] + a.max[2]) * 0.5;
                const bCenterZ = (b.min[2] + b.max[2]) * 0.5;
                if (aCenterZ <= bCenterZ) {
                    const gap = b.min[2] - a.max[2];
                    if (gap >= -maxOverlapMeters - tol && gap <= maxGapMeters + tol) {
                        const z = (a.max[2] + b.min[2]) * 0.5;
                        edges.push({ x1, z1: z, x2, z2: z });
                    }
                } else {
                    const gap = a.min[2] - b.max[2];
                    if (gap >= -maxOverlapMeters - tol && gap <= maxGapMeters + tol) {
                        const z = (b.max[2] + a.min[2]) * 0.5;
                        edges.push({ x1, z1: z, x2, z2: z });
                    }
                }
            }
        }
    }

    return edges;
};
