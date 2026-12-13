import { Vec3 } from 'playcanvas';

import type { Scene } from '../scene';

import { computeWorldAabbFromTransform, detectWallContacts } from './assembly-geometry';
import type { AabbMinMax } from './assembly-geometry';
import type { GlbModelElement } from './glb-model';

export interface AssemblyHotspotOverlayItem {
    id: string;
    sourceInstanceId: string;
    targetInstanceId: string;
    label: string;
    position: [number, number, number];
}

const tmpWorldA = new Vec3();
const tmpWorldB = new Vec3();
const tmpScreenA = new Vec3();
const tmpScreenB = new Vec3();

/**
 * Event-driven 2D orthographic plan overlay rendered on a transparent `<canvas>`
 * inside `postrender` only when `enabled && dirty`.
 */
export class TopDownOverlay {
    private scene: Scene;
    private getWebglCanvas: () => HTMLCanvasElement | null;
    private getRoomsById: () => Map<string, GlbModelElement>;
    private getActiveInstanceId: () => string | null;
    private parentSignal?: AbortSignal;

    private enabled = false;
    private dirty = false;
    private overlayCanvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;
    private resizeObserver: ResizeObserver | null = null;
    private controller: AbortController | null = null;
    private hotspots: AssemblyHotspotOverlayItem[] = [];
    private dpr = 1;
    private cssWidth = 0;
    private cssHeight = 0;

    constructor(
        scene: Scene,
        getWebglCanvas: () => HTMLCanvasElement | null,
        getRoomsById: () => Map<string, GlbModelElement>,
        getActiveInstanceId: () => string | null,
        parentSignal?: AbortSignal
    ) {
        this.scene = scene;
        this.getWebglCanvas = getWebglCanvas;
        this.getRoomsById = getRoomsById;
        this.getActiveInstanceId = getActiveInstanceId;
        this.parentSignal = parentSignal;
    }

    setHotspots(hotspots: AssemblyHotspotOverlayItem[]): void {
        const next = Array.isArray(hotspots) ? hotspots : [];
        if (next.length === this.hotspots.length) {
            let identical = true;
            for (let i = 0; i < next.length; i++) {
                const a = next[i];
                const b = this.hotspots[i];
                if (
                    a.id !== b.id ||
                    a.sourceInstanceId !== b.sourceInstanceId ||
                    a.targetInstanceId !== b.targetInstanceId ||
                    a.label !== b.label ||
                    a.position[0] !== b.position[0] ||
                    a.position[1] !== b.position[1] ||
                    a.position[2] !== b.position[2]
                ) {
                    identical = false;
                    break;
                }
            }
            if (identical) {
                return;
            }
        }
        this.hotspots = next.map((h) => ({
            ...h,
            position: [h.position[0], h.position[1], h.position[2]]
        }));
        this.markDirty();
    }

    markDirty(): void {
        this.dirty = true;
        if (this.enabled) {
            this.scene.forceRender = true;
        }
    }

    setEnabled(enabled: boolean): void {
        if (enabled === this.enabled) {
            if (enabled) {
                this.markDirty();
            }
            return;
        }
        this.enabled = enabled;
        if (enabled) {
            this.mount();
        } else {
            this.unmount();
        }
    }

    dispose(): void {
        this.enabled = false;
        this.unmount();
    }

    private syncCanvasSize(parent: HTMLElement): void {
        if (!this.overlayCanvas) return;
        const rect = parent.getBoundingClientRect();
        this.dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        this.cssWidth = Math.max(1, rect.width);
        this.cssHeight = Math.max(1, rect.height);
        this.overlayCanvas.width = Math.max(1, Math.round(this.cssWidth * this.dpr));
        this.overlayCanvas.height = Math.max(1, Math.round(this.cssHeight * this.dpr));
    }

    private mount(): void {
        this.unmount();
        if (this.parentSignal?.aborted) return;

        const webglCanvas = this.getWebglCanvas();
        const parent = webglCanvas?.parentElement;
        if (!parent || typeof document === 'undefined') return;

        const controller = new AbortController();
        this.controller = controller;
        const { signal } = controller;

        const canvas = document.createElement('canvas');
        canvas.style.position = 'absolute';
        canvas.style.inset = '0';
        canvas.style.width = '100%';
        canvas.style.height = '100%';
        canvas.style.pointerEvents = 'none';
        canvas.style.zIndex = '20';
        parent.appendChild(canvas);
        this.overlayCanvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.syncCanvasSize(parent);

        if (typeof ResizeObserver !== 'undefined') {
            const ro = new ResizeObserver(() => {
                this.syncCanvasSize(parent);
                this.markDirty();
            });
            ro.observe(parent);
            this.resizeObserver = ro;
        }

        if (typeof window !== 'undefined') {
            window.addEventListener('pagehide', () => this.dispose(), { signal });
        }

        if (this.parentSignal) {
            this.parentSignal.addEventListener('abort', () => this.dispose(), { once: true, signal });
        }

        const onDirty = () => {
            this.markDirty();
        };

        const onPostRender = () => {
            if (this.enabled && this.dirty) {
                this.dirty = false;
                this.draw();
            }
        };

        const dirtyEvents = [
            'glb.moved',
            'glb.localFrame',
            'glb.visibility',
            'glb.dimensionsChanged',
            'scene.elementAdded',
            'scene.elementRemoved',
            'scene.clear',
            'selection.changed',
            'updated:camera',
            'camera.resize'
        ];

        for (const ev of dirtyEvents) {
            this.scene.events.on(ev, onDirty);
        }
        this.scene.events.on('postrender', onPostRender);

        signal.addEventListener('abort', () => {
            for (const ev of dirtyEvents) {
                this.scene.events.off(ev, onDirty);
            }
            this.scene.events.off('postrender', onPostRender);
            this.resizeObserver?.disconnect();
            this.resizeObserver = null;
            canvas.remove();
            if (this.overlayCanvas === canvas) {
                this.overlayCanvas = null;
                this.ctx = null;
            }
        });

        this.dirty = true;
        this.scene.forceRender = true;
    }

    private unmount(): void {
        if (this.controller) {
            const ctrl = this.controller;
            this.controller = null;
            ctrl.abort();
        }
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.overlayCanvas?.remove();
        this.overlayCanvas = null;
        this.ctx = null;
        this.dirty = false;
    }

    private projectPoint(wx: number, wy: number, wz: number, outScreen: Vec3): boolean {
        tmpWorldA.set(wx, wy, wz);
        this.scene.camera.worldToScreen(tmpWorldA, outScreen);
        return Number.isFinite(outScreen.x) && Number.isFinite(outScreen.y);
    }

    private draw(): void {
        const ctx = this.ctx;
        if (!ctx || this.cssWidth <= 0 || this.cssHeight <= 0) return;

        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);

        const activeId = this.getActiveInstanceId();
        const roomsById = this.getRoomsById();
        const visibleBoxes: AabbMinMax[] = [];
        const visibleIds = new Set<string>();

        // 1. Visible room AABBs + labels + W x D m
        for (const model of roomsById.values()) {
            if (!model.visible) continue;
            visibleIds.add(model.instanceId);

            const box = computeWorldAabbFromTransform(model.getEffectiveLocalBoundMinMax(), model.getTransformDto());
            visibleBoxes.push(box);

            const midY = (box.min[1] + box.max[1]) * 0.5;
            const corners: [number, number][] = [
                [box.min[0], box.min[2]],
                [box.max[0], box.min[2]],
                [box.max[0], box.max[2]],
                [box.min[0], box.max[2]]
            ];

            let minSx = Infinity;
            let minSy = Infinity;
            let maxSx = -Infinity;
            let maxSy = -Infinity;
            let validCorners = 0;

            for (let i = 0; i < 4; i++) {
                if (this.projectPoint(corners[i][0], midY, corners[i][1], tmpScreenA)) {
                    const sx = tmpScreenA.x * this.cssWidth;
                    const sy = tmpScreenA.y * this.cssHeight;
                    if (sx < minSx) minSx = sx;
                    if (sy < minSy) minSy = sy;
                    if (sx > maxSx) maxSx = sx;
                    if (sy > maxSy) maxSy = sy;
                    validCorners++;
                }
            }

            if (validCorners < 4) continue;

            const isActive = model.instanceId === activeId;
            const rectW = Math.max(1, maxSx - minSx);
            const rectH = Math.max(1, maxSy - minSy);

            ctx.fillStyle = isActive ? 'rgba(56, 189, 248, 0.10)' : 'rgba(15, 23, 42, 0.12)';
            ctx.strokeStyle = isActive ? '#38bdf8' : 'rgba(148, 163, 184, 0.85)';
            ctx.lineWidth = isActive ? 2.25 : 1.5;
            ctx.fillRect(minSx, minSy, rectW, rectH);
            ctx.strokeRect(minSx, minSy, rectW, rectH);

            const dims = model.getMetricDimensions();
            const labelText = model.displayLabel || model.instanceId;
            const dimText = `${dims.width.toFixed(2)} × ${dims.depth.toFixed(2)} m`;
            const cx = (minSx + maxSx) * 0.5;
            const cy = (minSy + maxSy) * 0.5;

            ctx.font = '600 12px system-ui, -apple-system, sans-serif';
            const w1 = ctx.measureText(labelText).width;
            ctx.font = '500 11px monospace';
            const w2 = ctx.measureText(dimText).width;
            const boxW = Math.max(w1, w2) + 16;
            const boxH = 36;

            ctx.fillStyle = isActive ? 'rgba(12, 74, 110, 0.88)' : 'rgba(15, 23, 42, 0.82)';
            ctx.beginPath();
            ctx.roundRect(cx - boxW * 0.5, cy - boxH * 0.5, boxW, boxH, 6);
            ctx.fill();

            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = '#f8fafc';
            ctx.font = '600 12px system-ui, -apple-system, sans-serif';
            ctx.fillText(labelText, cx, cy - 7);
            ctx.fillStyle = '#7dd3fc';
            ctx.font = '500 11px monospace';
            ctx.fillText(dimText, cx, cy + 9);
        }

        // 2. Green wall contact edges
        const contacts = detectWallContacts(visibleBoxes, 0.05, 0.15);
        if (contacts.length > 0) {
            ctx.save();
            ctx.strokeStyle = '#22c55e';
            ctx.lineWidth = 3.5;
            ctx.lineCap = 'round';
            for (const edge of contacts) {
                tmpWorldA.set(edge.x1, 0, edge.z1);
                tmpWorldB.set(edge.x2, 0, edge.z2);
                this.scene.camera.worldToScreen(tmpWorldA, tmpScreenA);
                this.scene.camera.worldToScreen(tmpWorldB, tmpScreenB);
                if (
                    Number.isFinite(tmpScreenA.x) &&
                    Number.isFinite(tmpScreenA.y) &&
                    Number.isFinite(tmpScreenB.x) &&
                    Number.isFinite(tmpScreenB.y)
                ) {
                    ctx.beginPath();
                    ctx.moveTo(tmpScreenA.x * this.cssWidth, tmpScreenA.y * this.cssHeight);
                    ctx.lineTo(tmpScreenB.x * this.cssWidth, tmpScreenB.y * this.cssHeight);
                    ctx.stroke();
                }
            }
            ctx.restore();
        }

        // 3. 2D doorway pins & dashed connectors
        const visibleHotspots = this.hotspots.filter((h) => visibleIds.has(h.sourceInstanceId));
        if (visibleHotspots.length > 0) {
            const byId = new Map<string, AssemblyHotspotOverlayItem>();
            const byRoute = new Map<string, AssemblyHotspotOverlayItem>();
            for (const h of visibleHotspots) {
                byId.set(h.id, h);
                const routeKey = `${h.sourceInstanceId}::${h.targetInstanceId}`;
                if (!byRoute.has(routeKey)) {
                    byRoute.set(routeKey, h);
                }
            }

            const drawnPairs = new Set<string>();
            ctx.save();
            ctx.strokeStyle = '#f59e0b';
            ctx.lineWidth = 1.75;
            ctx.setLineDash([5, 4]);

            for (const h of visibleHotspots) {
                if (!visibleIds.has(h.targetInstanceId)) continue;
                let partner: AssemblyHotspotOverlayItem | undefined;
                if (h.id.endsWith('_a')) {
                    partner = byId.get(`${h.id.slice(0, -2)}_b`);
                } else if (h.id.endsWith('_b')) {
                    partner = byId.get(`${h.id.slice(0, -2)}_a`);
                }
                if (!partner) {
                    const reversePartner = byRoute.get(`${h.targetInstanceId}::${h.sourceInstanceId}`);
                    if (reversePartner && reversePartner !== h) {
                        partner = reversePartner;
                    }
                }
                if (!partner) continue;

                const pairKey = h.id < partner.id ? `${h.id}::${partner.id}` : `${partner.id}::${h.id}`;
                if (drawnPairs.has(pairKey)) continue;
                drawnPairs.add(pairKey);

                tmpWorldA.set(h.position[0], h.position[1], h.position[2]);
                tmpWorldB.set(partner.position[0], partner.position[1], partner.position[2]);
                this.scene.camera.worldToScreen(tmpWorldA, tmpScreenA);
                this.scene.camera.worldToScreen(tmpWorldB, tmpScreenB);
                if (
                    Number.isFinite(tmpScreenA.x) &&
                    Number.isFinite(tmpScreenA.y) &&
                    Number.isFinite(tmpScreenB.x) &&
                    Number.isFinite(tmpScreenB.y)
                ) {
                    ctx.beginPath();
                    ctx.moveTo(tmpScreenA.x * this.cssWidth, tmpScreenA.y * this.cssHeight);
                    ctx.lineTo(tmpScreenB.x * this.cssWidth, tmpScreenB.y * this.cssHeight);
                    ctx.stroke();
                }
            }
            ctx.restore();

            for (const h of visibleHotspots) {
                if (this.projectPoint(h.position[0], h.position[1], h.position[2], tmpScreenA)) {
                    const px = tmpScreenA.x * this.cssWidth;
                    const py = tmpScreenA.y * this.cssHeight;
                    ctx.beginPath();
                    ctx.arc(px, py, 5.5, 0, Math.PI * 2);
                    ctx.fillStyle = '#f59e0b';
                    ctx.fill();
                    ctx.lineWidth = 2;
                    ctx.strokeStyle = '#0f172a';
                    ctx.stroke();
                }
            }
        }

        // 4. North compass badge (-Z = Up/North)
        ctx.save();
        ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.roundRect(16, 16, 36, 44, 8);
        ctx.fill();
        ctx.stroke();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#38bdf8';
        ctx.font = '700 15px system-ui, sans-serif';
        ctx.fillText('↑', 34, 30);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '700 12px system-ui, sans-serif';
        ctx.fillText('N', 34, 47);
        ctx.restore();
    }
}
