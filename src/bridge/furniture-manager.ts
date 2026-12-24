import type { AppBase, ContainerResource, EventHandle, Quat, RenderComponent } from 'playcanvas';
import { Asset, BoundingBox, Entity, Mat4, Ray, Vec3 } from 'playcanvas';

import { Element, ElementType } from '../element';
import type { Events } from '../events';
import type { Pivot } from '../pivot';
import type { Scene } from '../scene';
import type { Serializer } from '../serializer';
import { Transform } from '../transform';

import {
    clampScaleAxis,
    computeWorldAabbFromLocal,
    computeWorldAabbFromTransform,
    computeWrapperLocalBound,
    resolveScaleAxes,
    round4
} from './assembly-geometry';
import type { AabbMinMax, MeshBoundSource } from './assembly-geometry';
import { buildEntityBvhCache, extractModelFilename, raycastCameraAgainstEntities } from './glb-model';
import type { GlbModelElement, RoomTransformDto } from './glb-model';

export interface StagedFurnitureLoadItem {
    instanceId: string;
    furnitureAssetId: string;
    roomInstanceId: string;
    signedModelUrl: string;
    transform?: Partial<RoomTransformDto> | null;
    label?: string | null;
    visible?: boolean;
    floorLocked?: boolean;
}

export interface FurnitureLoadedEventPayload {
    instanceId: string;
    localBounds: AabbMinMax;
    floorSnappedY: number;
    transform: RoomTransformDto;
}

export interface FurnitureLoadErrorEventPayload {
    instanceId: string;
    message: string;
}

export interface FurnitureSelectedEventPayload {
    instanceId: string | null;
    roomInstanceId?: string;
}

export interface FurnitureTransformChangedEventPayload {
    instanceId: string;
    transform: RoomTransformDto;
    floorLocked: boolean;
}

export type FurnitureNotifyCallback = (msg: {
    type: string;
    instanceId?: string | null;
    roomInstanceId?: string;
    localBounds?: AabbMinMax;
    floorSnappedY?: number;
    transform?: RoomTransformDto;
    floorLocked?: boolean;
    message?: string;
}) => void;

const MAX_STAGED_FURNITURE = 60;
const FURNITURE_LOAD_CONCURRENCY = 3;
const FURNITURE_KEY_LIGHT_NAME = 'furnitureKeyLight';

const tmpPivotPos = new Vec3();
const tmpBoundMin = new Vec3();
const tmpBoundMax = new Vec3();
const tmpPivotSync = new Transform();
const tmpRayNear = new Vec3();
const tmpRayFar = new Vec3();
const tmpRayDir = new Vec3();
const tmpRay = new Ray();

/**
 * Computes the vertical pivot offset (`-bound.min.y`) so the unscaled GLB's
 * lowest vertex sits at local `y = 0` inside its parent `furnitureEntity`.
 */
export const computeFurnitureFloorOffsetY = (localBounds: AabbMinMax): number => {
    const minY = localBounds?.min?.[1];
    return typeof minY === 'number' && Number.isFinite(minY) ? round4(-minY) : 0;
};

/**
 * Builds the initial world-space furniture transform, snapping `position[1]` to
 * `roomFloorY` when no explicit transform is supplied.
 */
export const buildFurnitureSpawnTransform = (
    roomCenterX: number,
    roomFloorY: number,
    roomCenterZ: number,
    existing?: Partial<RoomTransformDto> | null
): RoomTransformDto => {
    const pos =
        Array.isArray(existing?.position) && existing.position.length >= 3
            ? [
                  round4(Number(existing.position[0]) || 0),
                  round4(Number(existing.position[1]) || 0),
                  round4(Number(existing.position[2]) || 0)
              ]
            : [round4(roomCenterX), round4(roomFloorY), round4(roomCenterZ)];

    const rot =
        Array.isArray(existing?.rotationEulerDeg) && existing.rotationEulerDeg.length >= 3
            ? [
                  round4(Number(existing.rotationEulerDeg[0]) || 0),
                  round4(Number(existing.rotationEulerDeg[1]) || 0),
                  round4(Number(existing.rotationEulerDeg[2]) || 0)
              ]
            : [0, 0, 0];

    const scaleAxes = resolveScaleAxes({
        scale: typeof existing?.scale === 'number' ? existing.scale : 1,
        scaleAxes: existing?.scaleAxes ?? null
    });

    return {
        position: [pos[0], pos[1], pos[2]],
        rotationEulerDeg: [rot[0], rot[1], rot[2]],
        scale: round4((scaleAxes[0] + scaleAxes[1] + scaleAxes[2]) / 3),
        scaleAxes: [round4(scaleAxes[0]), round4(scaleAxes[1]), round4(scaleAxes[2])]
    };
};

/**
 * Computes the world-space AABB of a furniture item whose inner `furniturePivotNode`
 * applies `floorOffsetY` in local Y before `furnitureEntity`'s world transform.
 */
export const computeFurnitureWorldBounds = (
    localBounds: AabbMinMax,
    floorOffsetY: number,
    transform: RoomTransformDto
): AabbMinMax => {
    const shiftedBound: AabbMinMax = {
        min: [localBounds.min[0], localBounds.min[1] + floorOffsetY, localBounds.min[2]],
        max: [localBounds.max[0], localBounds.max[1] + floorOffsetY, localBounds.max[2]]
    };
    return computeWorldAabbFromTransform(shiftedBound, transform);
};

const collectContainerLocalBounds = (containerEntity: Entity): AabbMinMax => {
    const sources: MeshBoundSource[] = [];
    const invRoot = new Mat4().copy(containerEntity.getWorldTransform()).invert();
    const renders = containerEntity.findComponents('render') as RenderComponent[];

    for (const render of renders) {
        for (const mi of render.meshInstances) {
            const relMat = new Mat4().mul2(invRoot, mi.node.getWorldTransform());
            let fallbackAabb: AabbMinMax | null = null;
            if (mi.mesh?.aabb) {
                const min = mi.mesh.aabb.getMin();
                const max = mi.mesh.aabb.getMax();
                fallbackAabb = {
                    min: [min.x, min.y, min.z],
                    max: [max.x, max.y, max.z]
                };
            } else if (mi.aabb) {
                const min = mi.aabb.getMin();
                const max = mi.aabb.getMax();
                fallbackAabb = {
                    min: [min.x, min.y, min.z],
                    max: [max.x, max.y, max.z]
                };
            }
            sources.push({
                positions: null,
                relMat,
                fallbackAabb
            });
        }
    }

    const raw = computeWrapperLocalBound(sources, null);
    return {
        min: [round4(raw.min[0]), round4(raw.min[1]), round4(raw.min[2])],
        max: [round4(raw.max[0]), round4(raw.max[1]), round4(raw.max[2])]
    };
};

interface CachedFurnitureAsset {
    assetId: string;
    url: string;
    asset: Asset | null;
    refCount: number;
    inFlight: Promise<Asset> | null;
}

export class FurnitureElement extends Element {
    readonly isFurniture = true;
    entity: Entity;
    pivotNode: Entity;
    asset: Asset;
    instanceId: string;
    furnitureAssetId: string;
    roomInstanceId: string;
    label: string;
    localBounds: AabbMinMax;
    floorOffsetY: number;
    floorSnappedY: number;
    floorLocked: boolean;

    private worldBoundStorage = new BoundingBox();
    private _visible = true;
    private getRoomFloorY: (roomInstanceId: string, fallbackY: number) => number;
    private onTransformMoving: (el: FurnitureElement) => void;
    private onDisposeAsset: (assetId: string) => void;

    constructor(opts: {
        asset: Asset;
        entity: Entity;
        pivotNode: Entity;
        instanceId: string;
        furnitureAssetId: string;
        roomInstanceId: string;
        label: string;
        localBounds: AabbMinMax;
        floorOffsetY: number;
        floorSnappedY: number;
        floorLocked: boolean;
        visible: boolean;
        getRoomFloorY: (roomInstanceId: string, fallbackY: number) => number;
        onTransformMoving: (el: FurnitureElement) => void;
        onDisposeAsset: (assetId: string) => void;
    }) {
        super(ElementType.other);
        this.asset = opts.asset;
        this.entity = opts.entity;
        this.pivotNode = opts.pivotNode;
        this.instanceId = opts.instanceId;
        this.furnitureAssetId = opts.furnitureAssetId;
        this.roomInstanceId = opts.roomInstanceId;
        this.label = opts.label;
        this.localBounds = opts.localBounds;
        this.floorOffsetY = opts.floorOffsetY;
        this.floorSnappedY = opts.floorSnappedY;
        this.floorLocked = opts.floorLocked;
        this._visible = opts.visible;
        this.getRoomFloorY = opts.getRoomFloorY;
        this.onTransformMoving = opts.onTransformMoving;
        this.onDisposeAsset = opts.onDisposeAsset;
    }

    get visible(): boolean {
        return this._visible;
    }

    set visible(value: boolean) {
        if (value === this._visible) return;
        this._visible = value;
        if (this.entity) {
            this.entity.enabled = value;
        }
        if (this.scene) {
            this.scene.boundDirty = true;
            this.scene.forceRender = true;
        }
    }

    private updateWorldBound(): void {
        if (!this.entity) return;
        const shiftedMin: [number, number, number] = [
            this.localBounds.min[0],
            this.localBounds.min[1] + this.floorOffsetY,
            this.localBounds.min[2]
        ];
        const shiftedMax: [number, number, number] = [
            this.localBounds.max[0],
            this.localBounds.max[1] + this.floorOffsetY,
            this.localBounds.max[2]
        ];
        const world = computeWorldAabbFromLocal(shiftedMin, shiftedMax, this.entity.getWorldTransform());
        tmpBoundMin.set(world.min[0], world.min[1], world.min[2]);
        tmpBoundMax.set(world.max[0], world.max[1], world.max[2]);
        this.worldBoundStorage.setMinMax(tmpBoundMin, tmpBoundMax);
    }

    override add(): void {
        this.scene.contentRoot.addChild(this.entity);
        this.entity.enabled = this._visible;
        this.updateWorldBound();
        this.scene.boundDirty = true;
        this.scene.forceRender = true;
    }

    override remove(): void {
        this.entity.remove();
        this.entity.destroy();
        this.onDisposeAsset(this.furnitureAssetId);
        if (this.scene) {
            this.scene.boundDirty = true;
            this.scene.forceRender = true;
        }
    }

    override serialize(serializer: Serializer): void {
        serializer.packa(this.entity.getWorldTransform().data);
        serializer.pack(this.entity.enabled);
    }

    override get worldBound(): BoundingBox | null {
        if (!this.entity || !this._visible) return null;
        this.updateWorldBound();
        return this.worldBoundStorage;
    }

    getPivot(result: Transform): void {
        const cx = (this.localBounds.min[0] + this.localBounds.max[0]) * 0.5;
        const cy = (this.localBounds.min[1] + this.localBounds.max[1]) * 0.5 + this.floorOffsetY;
        const cz = (this.localBounds.min[2] + this.localBounds.max[2]) * 0.5;
        tmpPivotPos.set(cx, cy, cz);
        this.entity.getLocalTransform().transformPoint(tmpPivotPos, tmpPivotPos);
        result.set(tmpPivotPos, this.entity.getLocalRotation(), this.entity.getLocalScale());
    }

    override move(position?: Vec3, rotation?: Quat, scale?: Vec3): void {
        if (position) {
            if (this.floorLocked) {
                const lockedY = this.getRoomFloorY(this.roomInstanceId, this.floorSnappedY);
                this.floorSnappedY = lockedY;
                this.entity.setLocalPosition(position.x, lockedY, position.z);
            } else {
                this.entity.setLocalPosition(position);
            }
        }
        if (rotation) {
            this.entity.setLocalRotation(rotation);
        }
        if (scale) {
            this.entity.setLocalScale(clampScaleAxis(scale.x), clampScaleAxis(scale.y), clampScaleAxis(scale.z));
        }

        this.updateWorldBound();
        if (this.scene) {
            this.scene.boundDirty = true;
            this.scene.forceRender = true;
        }
        this.onTransformMoving(this);
    }

    getTransformDto(): RoomTransformDto {
        const pos = this.entity.getLocalPosition();
        const euler = this.entity.getLocalEulerAngles();
        const sc = this.entity.getLocalScale();
        return {
            position: [round4(pos.x), round4(pos.y), round4(pos.z)],
            rotationEulerDeg: [round4(euler.x), round4(euler.y), round4(euler.z)],
            scale: round4((sc.x + sc.y + sc.z) / 3),
            scaleAxes: [round4(sc.x), round4(sc.y), round4(sc.z)]
        };
    }

    setTransformDto(t: Partial<RoomTransformDto>, floorLocked?: boolean): void {
        if (floorLocked !== undefined) {
            this.floorLocked = floorLocked;
        }

        if (Array.isArray(t.position) && t.position.length >= 3) {
            const x = Number(t.position[0]) || 0;
            const rawY = Number(t.position[1]) || 0;
            const z = Number(t.position[2]) || 0;
            if (floorLocked === undefined && Math.abs(rawY - this.floorSnappedY) > 1e-3) {
                this.floorLocked = false;
            }
            const y = this.floorLocked ? this.getRoomFloorY(this.roomInstanceId, this.floorSnappedY) : rawY;
            this.entity.setLocalPosition(x, y, z);
        } else if (this.floorLocked) {
            const cur = this.entity.getLocalPosition();
            const floorY = this.getRoomFloorY(this.roomInstanceId, this.floorSnappedY);
            this.floorSnappedY = floorY;
            this.entity.setLocalPosition(cur.x, floorY, cur.z);
        }

        if (Array.isArray(t.rotationEulerDeg) && t.rotationEulerDeg.length >= 3) {
            this.entity.setLocalEulerAngles(
                Number(t.rotationEulerDeg[0]) || 0,
                Number(t.rotationEulerDeg[1]) || 0,
                Number(t.rotationEulerDeg[2]) || 0
            );
        }

        if (
            Array.isArray(t.scaleAxes) &&
            t.scaleAxes.length === 3 &&
            t.scaleAxes.every((n) => typeof n === 'number' && Number.isFinite(n))
        ) {
            this.entity.setLocalScale(
                clampScaleAxis(t.scaleAxes[0]),
                clampScaleAxis(t.scaleAxes[1]),
                clampScaleAxis(t.scaleAxes[2])
            );
        } else if (typeof t.scale === 'number' && Number.isFinite(t.scale)) {
            const safeScale = clampScaleAxis(t.scale);
            this.entity.setLocalScale(safeScale, safeScale, safeScale);
        }

        this.updateWorldBound();
        if (this.scene) {
            this.scene.boundDirty = true;
            this.scene.forceRender = true;
        }
    }

    snapToFloor(floorY: number): RoomTransformDto {
        this.floorSnappedY = round4(floorY);
        this.floorLocked = true;
        const pos = this.entity.getLocalPosition();
        this.entity.setLocalPosition(pos.x, this.floorSnappedY, pos.z);
        this.updateWorldBound();
        if (this.scene) {
            this.scene.boundDirty = true;
            this.scene.forceRender = true;
        }
        return this.getTransformDto();
    }
}

export class FurnitureManager {
    private events: Events;
    private scene: Scene;
    private getRoomById: (roomInstanceId: string) => GlbModelElement | null;
    private notify: FurnitureNotifyCallback;

    private itemsById = new Map<string, FurnitureElement>();
    private assetCache = new Map<string, CachedFurnitureAsset>();
    private selectedInstanceId: string | null = null;
    private globalVisible = true;
    private loadGeneration = 0;
    private loadAbortController: AbortController | null = null;
    private transformThrottleTimer: ReturnType<typeof setTimeout> | null = null;
    private lastTransformEmitAt = 0;
    private eventHandles: EventHandle[] = [];
    private keyLightEntity: Entity | null = null;
    private disposed = false;

    constructor(opts: {
        events: Events;
        scene: Scene;
        getRoomById: (roomInstanceId: string) => GlbModelElement | null;
        notify: FurnitureNotifyCallback;
    }) {
        this.events = opts.events;
        this.scene = opts.scene;
        this.getRoomById = opts.getRoomById;
        this.notify = opts.notify;

        this.eventHandles.push(
            this.events.on('pivot.ended', () => {
                if (this.disposed || !this.selectedInstanceId) return;
                const el = this.itemsById.get(this.selectedInstanceId);
                if (!el) return;
                this.flushTransformThrottle();
                this.lastTransformEmitAt = performance.now();
                this.emitTransformChanged(el);
                if (el.floorLocked) {
                    el.getPivot(tmpPivotSync);
                    const pivot = this.events.invoke('pivot') as Pivot | undefined;
                    pivot?.place(tmpPivotSync);
                }
            }),
            this.events.on('selection.changed', (sel: unknown) => {
                if (this.disposed) return;
                if (sel && (sel as FurnitureElement).isFurniture) {
                    const furn = sel as FurnitureElement;
                    if (this.selectedInstanceId !== furn.instanceId) {
                        this.selectedInstanceId = furn.instanceId;
                    }
                } else if (this.selectedInstanceId !== null) {
                    this.selectedInstanceId = null;
                    this.notify({
                        type: 'studio:furnitureSelected',
                        instanceId: null
                    });
                }
            })
        );
    }

    get count(): number {
        return this.itemsById.size;
    }

    get activeSelectionId(): string | null {
        return this.selectedInstanceId;
    }

    getActiveElement(): FurnitureElement | null {
        if (!this.selectedInstanceId) return null;
        return this.itemsById.get(this.selectedInstanceId) ?? null;
    }

    private getRoomFloorY = (roomInstanceId: string, fallbackY = 0): number => {
        const room = this.getRoomById(roomInstanceId);
        return room ? room.getFloorY() : fallbackY;
    };

    private getRoomCenterXZ(roomInstanceId: string): [number, number] {
        const room = this.getRoomById(roomInstanceId);
        const wb = room?.worldBound;
        if (!wb) return [0, 0];
        return [round4(wb.center.x), round4(wb.center.z)];
    }

    private ensureLighting(): void {
        if (this.keyLightEntity || !this.scene?.app?.root) return;
        const app = this.scene.app;
        if (
            app.scene.ambientLight.r === 0 &&
            app.scene.ambientLight.g === 0 &&
            app.scene.ambientLight.b === 0
        ) {
            app.scene.ambientLight.set(0.55, 0.55, 0.55);
        }
        const light = new Entity(FURNITURE_KEY_LIGHT_NAME, app);
        light.addComponent('light', {
            type: 'directional',
            intensity: 0.9,
            castShadows: false
        });
        light.setLocalEulerAngles(48, 35, 0);
        app.root.addChild(light);
        this.keyLightEntity = light;
    }

    private removeLighting(): void {
        if (this.keyLightEntity) {
            this.keyLightEntity.remove();
            this.keyLightEntity.destroy();
            this.keyLightEntity = null;
        }
    }

    private flushTransformThrottle(): void {
        if (this.transformThrottleTimer !== null) {
            clearTimeout(this.transformThrottleTimer);
            this.transformThrottleTimer = null;
        }
    }

    private emitTransformChanged(el: FurnitureElement): void {
        this.notify({
            type: 'studio:furnitureTransformChanged',
            instanceId: el.instanceId,
            transform: el.getTransformDto(),
            floorLocked: el.floorLocked
        });
    }

    private handleElementMoving = (el: FurnitureElement): void => {
        const now = performance.now();
        const elapsed = now - this.lastTransformEmitAt;
        if (elapsed >= 66) {
            this.flushTransformThrottle();
            this.lastTransformEmitAt = now;
            this.emitTransformChanged(el);
        } else if (this.transformThrottleTimer === null) {
            this.transformThrottleTimer = setTimeout(() => {
                this.transformThrottleTimer = null;
                if (this.disposed || this.itemsById.get(el.instanceId) !== el) return;
                this.lastTransformEmitAt = performance.now();
                this.emitTransformChanged(el);
            }, 66 - elapsed);
        }
    };

    private disposeAssetIfUnused(entry: CachedFurnitureAsset): void {
        if (entry.refCount > 0) return;
        if (this.assetCache.get(entry.assetId) === entry) {
            this.assetCache.delete(entry.assetId);
        }
        if (entry.asset) {
            try {
                this.scene.app.assets.remove(entry.asset);
            } catch {
                // ignore during app teardown
            }
            try {
                entry.asset.unload();
            } catch {
                // ignore double unload
            }
            entry.asset = null;
        }
    }

    private releaseAsset = (assetId: string): void => {
        const entry = this.assetCache.get(assetId);
        if (!entry) return;
        entry.refCount = Math.max(0, entry.refCount - 1);
        if (entry.refCount <= 0 && entry.asset) {
            this.disposeAssetIfUnused(entry);
        }
    };

    private acquireAsset(assetId: string, url: string, signal?: AbortSignal): Promise<Asset> {
        if (signal?.aborted) {
            return Promise.reject(new Error('Furniture load aborted'));
        }

        const existing = this.assetCache.get(assetId);
        if (existing) {
            if (existing.asset) {
                existing.refCount++;
                return Promise.resolve(existing.asset);
            }
            if (existing.inFlight) {
                existing.refCount++;
                return existing.inFlight.then((asset) => {
                    if (signal?.aborted || existing.refCount <= 0) {
                        this.releaseAsset(assetId);
                        throw new Error('Furniture load aborted');
                    }
                    return asset;
                });
            }
        }

        const entry: CachedFurnitureAsset = {
            assetId,
            url,
            asset: null,
            refCount: 1,
            inFlight: null
        };
        this.assetCache.set(assetId, entry);

        const rawFilename = extractModelFilename(url, `${assetId}.glb`);
        const assetName = rawFilename.toLowerCase().endsWith('.glb') ? rawFilename : `${rawFilename}.glb`;
        const app: AppBase = this.scene.app;

        const promise = new Promise<Asset>((resolve, reject) => {
            const asset = new Asset(assetName, 'container', { url, filename: assetName });
            let settled = false;

            const onAbort = () => {
                if (settled) return;
                settled = true;
                try {
                    app.assets.remove(asset);
                } catch {
                    // ignore
                }
                try {
                    asset.unload();
                } catch {
                    // ignore
                }
                reject(new Error('Furniture load aborted'));
            };

            if (signal) {
                signal.addEventListener('abort', onAbort, { once: true });
            }

            asset.once('load', () => {
                signal?.removeEventListener('abort', onAbort);
                if (settled) {
                    try {
                        app.assets.remove(asset);
                        asset.unload();
                    } catch {
                        // ignore
                    }
                    return;
                }
                settled = true;
                if (entry.refCount <= 0 || this.disposed) {
                    try {
                        app.assets.remove(asset);
                        asset.unload();
                    } catch {
                        // ignore
                    }
                    if (this.assetCache.get(assetId) === entry) {
                        this.assetCache.delete(assetId);
                    }
                    reject(new Error('Furniture asset evicted while loading'));
                    return;
                }
                entry.asset = asset;
                entry.inFlight = null;
                resolve(asset);
            });

            asset.once('error', (err) => {
                signal?.removeEventListener('abort', onAbort);
                if (settled) return;
                settled = true;
                try {
                    app.assets.remove(asset);
                    asset.unload();
                } catch {
                    // ignore
                }
                reject(typeof err === 'string' ? new Error(err) : new Error(String(err || 'Failed to load GLB')));
            });

            app.assets.add(asset);
            app.assets.load(asset);
        }).catch((err) => {
            entry.inFlight = null;
            entry.refCount = Math.max(0, entry.refCount - 1);
            if (this.assetCache.get(assetId) === entry && !entry.asset && entry.refCount <= 0) {
                this.assetCache.delete(assetId);
            }
            throw err;
        });

        entry.inFlight = promise;
        return promise;
    }

    private instantiateElement(item: StagedFurnitureLoadItem, asset: Asset): FurnitureElement {
        const app = this.scene.app;
        const resource = asset.resource as ContainerResource;
        const containerEntity = resource.instantiateRenderEntity();
        containerEntity.name = item.label?.trim() || `${item.furnitureAssetId}.glb`;

        buildEntityBvhCache(containerEntity);
        const localBounds = collectContainerLocalBounds(containerEntity);
        const floorOffsetY = computeFurnitureFloorOffsetY(localBounds);

        const furniturePivotNode = new Entity('furniturePivotNode', app);
        furniturePivotNode.setLocalPosition(0, floorOffsetY, 0);
        furniturePivotNode.addChild(containerEntity);

        const furnitureEntity = new Entity(`furniture:${item.instanceId}`, app);
        furnitureEntity.addChild(furniturePivotNode);

        const roomFloorY = this.getRoomFloorY(item.roomInstanceId, 0);
        const [centerX, centerZ] = this.getRoomCenterXZ(item.roomInstanceId);
        const spawnTransform = buildFurnitureSpawnTransform(centerX, roomFloorY, centerZ, item.transform);
        const inferredFloorLocked =
            typeof item.floorLocked === 'boolean'
                ? item.floorLocked
                : item.transform?.position
                  ? Math.abs(spawnTransform.position[1] - roomFloorY) <= 1e-3
                  : true;

        const el = new FurnitureElement({
            asset,
            entity: furnitureEntity,
            pivotNode: furniturePivotNode,
            instanceId: item.instanceId,
            furnitureAssetId: item.furnitureAssetId,
            roomInstanceId: item.roomInstanceId,
            label: item.label?.trim() || 'قطعة أثاث',
            localBounds,
            floorOffsetY,
            floorSnappedY: roomFloorY,
            floorLocked: inferredFloorLocked,
            visible: this.globalVisible && item.visible !== false,
            getRoomFloorY: this.getRoomFloorY,
            onTransformMoving: this.handleElementMoving,
            onDisposeAsset: this.releaseAsset
        });

        el.setTransformDto(spawnTransform, inferredFloorLocked);
        return el;
    }

    async loadStagedFurniture(items: StagedFurnitureLoadItem[]): Promise<{
        success: boolean;
        loadedCount: number;
        failedInstanceIds: string[];
    }> {
        const list = Array.isArray(items) ? items.slice(0, MAX_STAGED_FURNITURE) : [];
        this.clear();

        if (list.length === 0) {
            return { success: true, loadedCount: 0, failedInstanceIds: [] };
        }

        const gen = ++this.loadGeneration;
        const abortCtrl = new AbortController();
        this.loadAbortController = abortCtrl;
        this.ensureLighting();

        let nextIndex = 0;
        let loadedCount = 0;
        const failedInstanceIds: string[] = [];

        const worker = async () => {
            while (true) {
                const idx = nextIndex++;
                if (idx >= list.length || gen !== this.loadGeneration || this.disposed) return;

                const item = list[idx];
                try {
                    const asset = await this.acquireAsset(item.furnitureAssetId, item.signedModelUrl, abortCtrl.signal);
                    if (gen !== this.loadGeneration || this.disposed) {
                        this.releaseAsset(item.furnitureAssetId);
                        return;
                    }

                    const el = this.instantiateElement(item, asset);
                    await this.scene.add(el);
                    this.itemsById.set(el.instanceId, el);
                    loadedCount++;

                    this.notify({
                        type: 'studio:furnitureLoaded',
                        instanceId: el.instanceId,
                        localBounds: el.localBounds,
                        floorSnappedY: el.floorSnappedY,
                        transform: el.getTransformDto()
                    });
                } catch (err: unknown) {
                    if (gen !== this.loadGeneration || this.disposed) return;
                    const message = err instanceof Error ? err.message : String(err);
                    failedInstanceIds.push(item.instanceId);
                    this.notify({
                        type: 'studio:furnitureLoadError',
                        instanceId: item.instanceId,
                        message
                    });
                }
            }
        };

        await Promise.all(
            Array.from({ length: Math.min(FURNITURE_LOAD_CONCURRENCY, list.length) }, () => worker())
        );

        this.scene.forceRender = true;
        return {
            success: failedInstanceIds.length === 0,
            loadedCount,
            failedInstanceIds
        };
    }

    async addFurniture(
        item: StagedFurnitureLoadItem & { select?: boolean; focus?: boolean }
    ): Promise<{
        success: boolean;
        instanceId: string;
        localBounds: AabbMinMax;
        floorSnappedY: number;
        transform: RoomTransformDto;
        floorLocked: boolean;
    }> {
        if (this.itemsById.size >= MAX_STAGED_FURNITURE && !this.itemsById.has(item.instanceId)) {
            const msg = `Cannot exceed ${MAX_STAGED_FURNITURE} staged furniture items per property.`;
            this.notify({ type: 'studio:furnitureLoadError', instanceId: item.instanceId, message: msg });
            throw new Error(msg);
        }

        // Replace cleanly if re-added with same instanceId
        if (this.itemsById.has(item.instanceId)) {
            this.removeFurniture(item.instanceId);
        }

        const gen = this.loadGeneration;
        const signal = this.loadAbortController?.signal;
        this.ensureLighting();

        let asset: Asset;
        try {
            asset = await this.acquireAsset(item.furnitureAssetId, item.signedModelUrl, signal);
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this.notify({
                type: 'studio:furnitureLoadError',
                instanceId: item.instanceId,
                message
            });
            throw err instanceof Error ? err : new Error(message);
        }

        if (gen !== this.loadGeneration || this.disposed) {
            this.releaseAsset(item.furnitureAssetId);
            throw new Error('Furniture load cancelled');
        }

        const el = this.instantiateElement(item, asset);
        await this.scene.add(el);
        this.itemsById.set(el.instanceId, el);

        const transform = el.getTransformDto();
        this.notify({
            type: 'studio:furnitureLoaded',
            instanceId: el.instanceId,
            localBounds: el.localBounds,
            floorSnappedY: el.floorSnappedY,
            transform
        });

        if (item.select !== false && el.visible) {
            this.selectFurniture(el.instanceId, Boolean(item.focus), true);
        } else if (item.focus && el.worldBound) {
            this.focusElement(el);
        }

        this.scene.forceRender = true;
        return {
            success: true,
            instanceId: el.instanceId,
            localBounds: el.localBounds,
            floorSnappedY: el.floorSnappedY,
            transform,
            floorLocked: el.floorLocked
        };
    }

    updateFurnitureTransform(
        instanceId: string,
        transform: Partial<RoomTransformDto>,
        floorLocked?: boolean
    ): {
        success: boolean;
        instanceId: string;
        transform: RoomTransformDto | null;
        floorLocked?: boolean;
    } {
        const el = this.itemsById.get(instanceId);
        if (!el) {
            return { success: false, instanceId, transform: null };
        }
        el.setTransformDto(transform, floorLocked);
        if (this.selectedInstanceId === instanceId) {
            el.getPivot(tmpPivotSync);
            const pivot = this.events.invoke('pivot') as Pivot | undefined;
            pivot?.place(tmpPivotSync);
        }
        const updated = el.getTransformDto();
        return {
            success: true,
            instanceId,
            transform: updated,
            floorLocked: el.floorLocked
        };
    }

    removeFurniture(instanceId: string): { success: boolean } {
        const el = this.itemsById.get(instanceId);
        if (!el) {
            return { success: false };
        }
        const wasSelected = this.selectedInstanceId === instanceId;
        this.itemsById.delete(instanceId);
        if (wasSelected) {
            this.selectedInstanceId = null;
            this.events.fire('selection', null);
            this.notify({
                type: 'studio:furnitureSelected',
                instanceId: null
            });
        }
        el.destroy();
        if (this.itemsById.size === 0) {
            this.removeLighting();
        }
        this.scene.boundDirty = true;
        this.scene.forceRender = true;
        return { success: true };
    }

    private focusElement(el: FurnitureElement, speed = 0.5): void {
        const bound = el.worldBound;
        if (!bound) return;
        this.scene.camera.focus({
            focalPoint: bound.center,
            radius: Math.max(0.8, bound.halfExtents.length() * 1.5),
            speed
        });
    }

    selectFurniture(
        instanceId: string | null,
        focus = false,
        notify = false
    ): { success: boolean; instanceId: string | null; roomInstanceId?: string } {
        if (!instanceId) {
            const hadSelection = this.selectedInstanceId !== null;
            this.selectedInstanceId = null;
            if (hadSelection) {
                this.events.fire('selection', null);
            }
            if (notify && hadSelection) {
                this.notify({ type: 'studio:furnitureSelected', instanceId: null });
            }
            return { success: true, instanceId: null };
        }

        const el = this.itemsById.get(instanceId);
        if (!el || !el.visible) {
            return { success: false, instanceId: this.selectedInstanceId };
        }

        this.selectedInstanceId = el.instanceId;
        this.events.fire('selection', el);
        if (focus) {
            this.focusElement(el);
        }
        if (notify) {
            this.notify({
                type: 'studio:furnitureSelected',
                instanceId: el.instanceId,
                roomInstanceId: el.roomInstanceId
            });
        }
        return { success: true, instanceId: el.instanceId, roomInstanceId: el.roomInstanceId };
    }

    snapFurnitureToFloor(instanceId: string): {
        success: boolean;
        instanceId: string;
        floorSnappedY?: number;
        transform?: RoomTransformDto | null;
        floorLocked?: boolean;
    } {
        const el = this.itemsById.get(instanceId);
        if (!el) {
            return { success: false, instanceId, transform: null };
        }
        const floorY = this.getRoomFloorY(el.roomInstanceId, el.floorSnappedY);
        const transform = el.snapToFloor(floorY);
        if (this.selectedInstanceId === instanceId) {
            el.getPivot(tmpPivotSync);
            const pivot = this.events.invoke('pivot') as Pivot | undefined;
            pivot?.place(tmpPivotSync);
        }
        this.emitTransformChanged(el);
        return {
            success: true,
            instanceId: el.instanceId,
            floorSnappedY: el.floorSnappedY,
            transform,
            floorLocked: true
        };
    }

    setFurnitureVisible(visible: boolean): { success: boolean; visible: boolean } {
        this.globalVisible = visible;
        for (const el of this.itemsById.values()) {
            el.visible = visible;
        }
        if (!visible && this.selectedInstanceId !== null) {
            this.selectedInstanceId = null;
            this.events.fire('selection', null);
            this.notify({ type: 'studio:furnitureSelected', instanceId: null });
        }
        this.scene.boundDirty = true;
        this.scene.forceRender = true;
        return { success: true, visible };
    }

    raycast(clientX: number, clientY: number, rect: DOMRect): { element: FurnitureElement; distance: number } | null {
        if (!this.globalVisible || this.itemsById.size === 0) return null;
        const cam = this.scene.camera?.mainCamera?.camera;
        if (!cam || rect.width <= 0 || rect.height <= 0) return null;

        const sx = clientX - rect.left;
        const sy = clientY - rect.top;
        cam.screenToWorld(sx, sy, cam.nearClip, tmpRayNear);
        cam.screenToWorld(sx, sy, cam.farClip, tmpRayFar);
        tmpRayDir.sub2(tmpRayFar, tmpRayNear).normalize();
        tmpRay.set(tmpRayNear, tmpRayDir);

        let bestDistance = Infinity;
        let bestElement: FurnitureElement | null = null;

        for (const el of this.itemsById.values()) {
            if (!el.visible) continue;
            const wb = el.worldBound;
            if (!wb || !wb.intersectsRay(tmpRay)) continue;

            const hitPt = raycastCameraAgainstEntities(cam, [el.entity], clientX, clientY, rect);
            if (!hitPt) continue;
            const dist = tmpRayNear.distance(hitPt);
            if (dist < bestDistance) {
                bestDistance = dist;
                bestElement = el;
            }
        }

        return bestElement ? { element: bestElement, distance: bestDistance } : null;
    }

    clear(): void {
        this.loadGeneration++;
        this.loadAbortController?.abort();
        this.loadAbortController = null;
        this.flushTransformThrottle();

        if (this.selectedInstanceId !== null) {
            this.selectedInstanceId = null;
            this.events.fire('selection', null);
        }

        for (const el of this.itemsById.values()) {
            el.destroy();
        }
        this.itemsById.clear();

        for (const entry of this.assetCache.values()) {
            entry.refCount = 0;
            this.disposeAssetIfUnused(entry);
        }
        this.assetCache.clear();
        this.removeLighting();
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.clear();
        for (const handle of this.eventHandles) {
            handle.off();
        }
        this.eventHandles.length = 0;
    }
}
