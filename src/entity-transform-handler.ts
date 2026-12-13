import type { AppBase, GraphNode } from 'playcanvas';
import { Mat4, Quat, Vec3 } from 'playcanvas';

import { clampScaleAxis, computeWorldAabbFromLocal } from './bridge/assembly-geometry';
import type { GlbModelElement } from './bridge/glb-model';
import { PlacePivotOp, EntityTransformOp, MultiOp } from './edit-ops';
import { ElementType } from './element';
import type { Events } from './events';
import type { Pivot } from './pivot';
import type { Splat } from './splat';
import { Transform } from './transform';
import type { TransformHandler } from './transform-handler';

type TransformTarget = Splat | GlbModelElement;

const mat = new Mat4();
const scaleMat = new Mat4();
const quat = new Quat();
const transform = new Transform();
const pivotSync = new Transform();
const scaleVec = new Vec3();
const posVec = new Vec3();

class EntityTransformHandler implements TransformHandler {
    events: Events;
    splat: TransformTarget;
    top: EntityTransformOp;
    pop: PlacePivotOp;
    bindMat = new Mat4();

    private activeTool: string | null = null;
    private startEntityPos = new Vec3();
    private startEntityRot = new Quat();
    private startEntityScale = new Vec3(1, 1, 1);
    private startPivotPos = new Vec3();
    private startPivotScale = new Vec3(1, 1, 1);
    private pinnedTargetMinY = 0;
    private attachedApp: AppBase | null = null;
    private cachedYArrows: GraphNode[] | null = null;
    private appliedHideY: boolean | null = null;

    constructor(events: Events) {
        this.events = events;

        events.on('pivot.started', () => {
            if (this.splat) {
                this.start();
            }
        });

        events.on('pivot.moved', (pivot: Pivot) => {
            if (this.splat) {
                this.update(pivot.transform);
            }
        });

        events.on('pivot.ended', () => {
            if (this.splat) {
                this.end();
            }
        });

        events.on('splat.localFrame', (splat: Splat) => {
            if (this.splat === splat) {
                this.placePivot();
            }
        });

        events.on('glb.localFrame', (model: GlbModelElement) => {
            if (this.splat === model) {
                this.placePivot();
            }
        });

        events.on('camera.topDownModeChanged', () => {
            this.appliedHideY = null;
            this.syncTranslateGizmoYHandle();
        });

        events.on('tool.activated', () => {
            this.invalidateYArrowCache();
            this.syncTranslateGizmoYHandle();
        });

        events.on('tool.deactivated', () => {
            this.invalidateYArrowCache();
            this.syncTranslateGizmoYHandle();
        });

        events.on('camera.focalPointPicked', (details: { splat: Splat; position: Vec3 }) => {
            if (this.splat && ['move', 'rotate', 'scale'].includes(this.events.invoke('tool.active'))) {
                const pivot = events.invoke('pivot') as Pivot;
                const newt = new Transform(details.position, pivot.transform.rotation, pivot.transform.scale);
                const op = new PlacePivotOp({ pivot, oldt: pivot.transform.clone(), newt });
                events.fire('edit.add', op);
            }
        });
    }

    private isTopDownLocked(): boolean {
        return this.events.functions.has('camera.topDownLocked')
            ? Boolean(this.events.invoke('camera.topDownLocked'))
            : false;
    }

    private ensureAppPrerenderHook(): AppBase | null {
        const app = this.splat?.scene?.app ?? (this.splat?.entity as unknown as { _app?: AppBase })?._app ?? null;
        if (app && this.attachedApp !== app) {
            this.attachedApp = app;
            app.on('prerender', () => {
                this.syncTranslateGizmoYHandle();
            });
        }
        return this.attachedApp;
    }

    private invalidateYArrowCache(): void {
        this.cachedYArrows = null;
        this.appliedHideY = null;
    }

    private ensureYArrowCache(app: AppBase): GraphNode[] {
        if (this.cachedYArrows !== null) {
            for (let i = 0; i < this.cachedYArrows.length; i++) {
                const node = this.cachedYArrows[i] as GraphNode & { _destroyed?: boolean };
                if (node._destroyed || !node.parent) {
                    this.cachedYArrows = null;
                    break;
                }
            }
        }
        if (this.cachedYArrows === null) {
            const arrows: GraphNode[] = [];
            const gizmos = app.root.find((node) => node.name === 'gizmo:translate');
            for (let i = 0; i < gizmos.length; i++) {
                const yArrow = gizmos[i].findByName('arrow:y');
                if (yArrow) {
                    arrows.push(yArrow);
                }
            }
            this.cachedYArrows = arrows;
        }
        return this.cachedYArrows;
    }

    private syncTranslateGizmoYHandle(): void {
        const app = this.ensureAppPrerenderHook();
        if (!app?.root) return;

        const activeTool = this.events.functions.has('tool.active') ? this.events.invoke('tool.active') : null;
        const shouldHideY = Boolean(this.splat) && this.isTopDownLocked() && activeTool === 'move';
        if (!shouldHideY && this.appliedHideY !== true) {
            return;
        }

        const arrows = this.ensureYArrowCache(app);
        for (let i = 0; i < arrows.length; i++) {
            arrows[i].enabled = !shouldHideY;
        }
        this.appliedHideY = shouldHideY;
    }

    placePivot() {
        // place initial pivot point
        this.splat.getPivot(transform);
        this.events.invoke('pivot').place(transform);
    }

    activate() {
        this.splat = this.events.invoke('selection') as TransformTarget;
        this.cachedYArrows = null;
        if (this.splat) {
            this.ensureAppPrerenderHook();
            this.placePivot();
            this.syncTranslateGizmoYHandle();
        }
    }

    deactivate() {
        this.splat = null;
        this.syncTranslateGizmoYHandle();
        this.invalidateYArrowCache();
    }

    start() {
        const pivot = this.events.invoke('pivot') as Pivot;
        const { transform } = pivot;
        const { entity } = this.splat;

        this.activeTool = this.events.functions.has('tool.active')
            ? (this.events.invoke('tool.active') as string | null)
            : null;

        // calculate bind matrix
        this.bindMat.setTRS(transform.position, transform.rotation, transform.scale);
        this.bindMat.invert();
        this.bindMat.mul2(this.bindMat, entity.getLocalTransform());

        const p = entity.getLocalPosition();
        const r = entity.getLocalRotation();
        const s = entity.getLocalScale();

        this.startEntityPos.copy(p);
        this.startEntityRot.copy(r);
        this.startEntityScale.copy(s);
        this.startPivotPos.copy(transform.position);
        this.startPivotScale.copy(transform.scale);

        if (this.splat.type === ElementType.model && this.activeTool === 'scale') {
            const model = this.splat as GlbModelElement;
            const localAabb = model.getEffectiveLocalBoundMinMax();
            const worldAabb = computeWorldAabbFromLocal(localAabb.min, localAabb.max, entity.getWorldTransform());
            const startMinY = worldAabb.min[1];
            this.pinnedTargetMinY = Math.abs(startMinY) < 1e-4 ? 0 : startMinY;
        }

        // create op
        this.top = new EntityTransformOp({
            splat: this.splat as Splat,
            oldt: new Transform(p, r, s),
            newt: new Transform(p, r, s)
        });

        this.pop = new PlacePivotOp({
            pivot,
            oldt: transform.clone(),
            newt: transform.clone()
        });
    }

    update(transform: Transform) {
        if (this.splat.type === ElementType.model && this.activeTool === 'scale') {
            const model = this.splat as GlbModelElement;
            const sx = clampScaleAxis(
                this.startEntityScale.x * (transform.scale.x / Math.max(1e-6, this.startPivotScale.x))
            );
            const sy = clampScaleAxis(
                this.startEntityScale.y * (transform.scale.y / Math.max(1e-6, this.startPivotScale.y))
            );
            const sz = clampScaleAxis(
                this.startEntityScale.z * (transform.scale.z / Math.max(1e-6, this.startPivotScale.z))
            );
            scaleVec.set(sx, sy, sz);

            mat.setTRS(transform.position, transform.rotation, scaleVec);
            mat.mul2(mat, this.bindMat);
            posVec.copy(mat.getTranslation());

            const localAabb = model.getEffectiveLocalBoundMinMax();
            scaleMat.setTRS(posVec, this.startEntityRot, scaleVec);
            const nextWorldAabb = computeWorldAabbFromLocal(localAabb.min, localAabb.max, scaleMat);
            posVec.y += this.pinnedTargetMinY - nextWorldAabb.min[1];

            this.splat.move(posVec, this.startEntityRot, scaleVec);
            this.top.newt.set(posVec, this.startEntityRot, scaleVec);
            this.pop.newt.copy(transform);
            this.events.fire('glb.transformMoving', model);
            return;
        }

        mat.setTRS(transform.position, transform.rotation, transform.scale);
        mat.mul2(mat, this.bindMat);
        quat.setFromMat4(mat);

        const t = mat.getTranslation();
        const r = quat;
        const s = mat.getScale();

        const lockXZ = this.splat.type === ElementType.model && this.activeTool === 'move' && this.isTopDownLocked();
        if (lockXZ) {
            t.y = this.startEntityPos.y;
        }

        this.splat.move(t, r, s);
        this.top.newt.set(t, r, s);
        this.pop.newt.copy(transform);
        if (lockXZ) {
            this.pop.newt.position.y = this.startPivotPos.y;
        }

        if (this.splat.type === ElementType.model) {
            this.events.fire('glb.transformMoving', this.splat as GlbModelElement);
        }
    }

    end() {
        // if anything changed then register the op with undo/redo system
        const { oldt, newt } = this.top;
        const changed = !oldt.equals(newt);
        const wasScale = this.splat.type === ElementType.model && this.activeTool === 'scale';

        if (wasScale) {
            this.splat.getPivot(pivotSync);
            this.pop.newt.copy(pivotSync);
        }

        if (changed) {
            this.events.fire('edit.add', new MultiOp([this.top, this.pop]));
        }

        if (this.splat.type === ElementType.model) {
            this.events.fire('glb.transformEnded', this.splat as GlbModelElement, changed);
            if (changed && wasScale) {
                this.placePivot();
            }
        }

        this.top = null;
        this.pop = null;
        this.activeTool = null;
    }
}

export { EntityTransformHandler };
