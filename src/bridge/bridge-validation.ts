/**
 * Pure WebGL/DOM-free bridge command validator shared by studio-bridge.ts and Node tests.
 */

export const isEmbedMode = (searchOrParams?: string | URLSearchParams | null): boolean => {
    if (!searchOrParams) return false;
    try {
        const params =
            typeof searchOrParams === 'string'
                ? new URLSearchParams(searchOrParams.startsWith('?') ? searchOrParams.slice(1) : searchOrParams)
                : searchOrParams;
        const raw = params.get('embed');
        if (raw == null) return false;
        const normalized = raw.trim().toLowerCase();
        return normalized === '1' || normalized === 'true';
    } catch {
        return false;
    }
};

const isId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

const isVector = (v: unknown, length = 3): v is number[] =>
    Array.isArray(v) && v.length === length && v.every((n) => typeof n === 'number' && Number.isFinite(n));

const isBounds = (b: unknown): boolean =>
    isVector(b, 6) ||
    (!!b &&
        typeof b === 'object' &&
        !Array.isArray(b) &&
        'min' in b &&
        'max' in b &&
        isVector((b as { min: unknown }).min) &&
        isVector((b as { max: unknown }).max));

const isValidScaleAxes = (v: unknown): boolean =>
    v == null ||
    (Array.isArray(v) &&
        v.length === 3 &&
        v.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0.01 && n <= 100));

const isValidTransform = (t: unknown): boolean =>
    !!t &&
    typeof t === 'object' &&
    !Array.isArray(t) &&
    Object.keys(t).length > 0 &&
    Object.entries(t).every(([k, v]) => {
        if (k === 'scale') {
            return typeof v === 'number' && Number.isFinite(v) && v > 0;
        }
        if (k === 'scaleAxes') {
            return isValidScaleAxes(v);
        }
        return (k === 'position' || k === 'rotationEulerDeg') && isVector(v);
    });

const isModelUrl = (url: unknown): boolean => {
    if (typeof url !== 'string') return false;
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
        return false;
    }
};

const isRoomPayload = (r: unknown): boolean => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
    const obj = r as Record<string, unknown>;
    return (
        isId(obj.instanceId) &&
        isModelUrl(obj.signedModelUrl) &&
        (obj.transform === undefined || isValidTransform(obj.transform)) &&
        (obj.cropBounds == null || isBounds(obj.cropBounds)) &&
        (obj.visible === undefined || typeof obj.visible === 'boolean') &&
        (obj.displayLabel === undefined || typeof obj.displayLabel === 'string')
    );
};

const isFurniturePayload = (f: unknown): boolean => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
    const obj = f as Record<string, unknown>;
    return (
        isId(obj.instanceId) &&
        obj.instanceId.trim().length <= 64 &&
        isId(obj.furnitureAssetId) &&
        isId(obj.roomInstanceId) &&
        isModelUrl(obj.signedModelUrl) &&
        (obj.transform === undefined || obj.transform === null || isValidTransform(obj.transform)) &&
        (obj.label === undefined || obj.label === null || typeof obj.label === 'string') &&
        (obj.visible === undefined || typeof obj.visible === 'boolean') &&
        (obj.floorLocked === undefined || typeof obj.floorLocked === 'boolean')
    );
};

const isMetricExtent = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0.05 && v <= 500;

const isHotspotEntry = (h: unknown): boolean => {
    if (!h || typeof h !== 'object' || Array.isArray(h)) return false;
    const obj = h as Record<string, unknown>;
    return (
        isId(obj.id) &&
        isId(obj.sourceInstanceId) &&
        isId(obj.targetInstanceId) &&
        typeof obj.label === 'string' &&
        isVector(obj.position, 3)
    );
};

export const validCommand = (type: string, p: Record<string, unknown>): boolean => {
    if (p.instanceId != null && !isId(p.instanceId)) return false;
    if (['focus', 'select', 'visible'].some((k) => p[k] !== undefined && typeof p[k] !== 'boolean')) {
        return false;
    }

    switch (type) {
        case 'studio:loadSog':
            return isModelUrl(p.signedModelUrl);
        case 'studio:setCropBox':
            return isVector(p.bounds, 6);
        case 'studio:setFloorTilt':
            return typeof p.degrees === 'number' && Number.isFinite(p.degrees);
        case 'studio:calibrateDoorScale':
            return (
                p.doorHeightMeters === undefined ||
                (typeof p.doorHeightMeters === 'number' && Number.isFinite(p.doorHeightMeters))
            );
        case 'studio:loadAssemblyRooms':
            return (
                Array.isArray(p.rooms) &&
                p.rooms.every(isRoomPayload) &&
                (p.concurrency === undefined || Number.isInteger(p.concurrency)) &&
                (p.activeInstanceId == null || isId(p.activeInstanceId))
            );
        case 'studio:addRoomInstance':
            return isRoomPayload(p);
        case 'studio:removeRoomInstance':
            return isId(p.instanceId);
        case 'studio:selectRoomInstance':
            return p.instanceId === null || isId(p.instanceId);
        case 'studio:setRoomTransform':
            return isId(p.instanceId) && isValidTransform(p.transform);
        case 'studio:setRoomVisibility':
            return isId(p.instanceId) && typeof p.visible === 'boolean';
        case 'studio:alignFloorY': {
            const levelAll = p.levelAll === true;
            if (p.levelAll !== undefined && typeof p.levelAll !== 'boolean') return false;
            if (!levelAll && !isId(p.instanceId)) return false;
            return (
                (p.targetFloorY === undefined ||
                    (typeof p.targetFloorY === 'number' && Number.isFinite(p.targetFloorY))) &&
                (p.referenceInstanceId === undefined || isId(p.referenceInstanceId))
            );
        }
        case 'studio:setGizmoMode':
            return ['translate', 'rotate', 'scale', 'none'].some((m) => m === p.mode);
        case 'studio:setRoomCropBox':
            return (
                isId(p.instanceId) &&
                (p.bounds === null || isBounds(p.bounds)) &&
                (p.commit === undefined || typeof p.commit === 'boolean')
            );
        case 'studio:setCameraPose':
            return (
                isVector(p.position) &&
                isVector(p.target) &&
                [p.speed, p.fov].every((v) => v === undefined || (typeof v === 'number' && Number.isFinite(v)))
            );
        case 'studio:captureSpawnPose':
            return p.instanceId === undefined || isId(p.instanceId);
        case 'studio:setRoomMetricDimensions': {
            if (!isId(p.instanceId) || typeof p.lockAspectRatio !== 'boolean') return false;
            const hasAny = p.widthMeters !== undefined || p.depthMeters !== undefined || p.heightMeters !== undefined;
            if (!hasAny) return false;
            return (
                (p.widthMeters === undefined || isMetricExtent(p.widthMeters)) &&
                (p.depthMeters === undefined || isMetricExtent(p.depthMeters)) &&
                (p.heightMeters === undefined || isMetricExtent(p.heightMeters))
            );
        }
        case 'studio:dockRoom':
            return (
                isId(p.instanceId) &&
                isId(p.targetInstanceId) &&
                p.instanceId !== p.targetInstanceId &&
                (p.side === 'north' || p.side === 'south' || p.side === 'east' || p.side === 'west') &&
                (p.alignment === 'start' || p.alignment === 'center' || p.alignment === 'end') &&
                typeof p.offsetCm === 'number' &&
                Number.isFinite(p.offsetCm) &&
                p.offsetCm >= -100 &&
                p.offsetCm <= 200
            );
        case 'studio:setTopDownMode':
            return typeof p.enabled === 'boolean';
        case 'studio:computeDoorwayPair':
            return (
                isId(p.sourceInstanceId) &&
                isId(p.targetInstanceId) &&
                p.sourceInstanceId !== p.targetInstanceId &&
                (p.insetMeters === undefined ||
                    (typeof p.insetMeters === 'number' &&
                        Number.isFinite(p.insetMeters) &&
                        p.insetMeters > 0 &&
                        p.insetMeters <= 2)) &&
                (p.heightMeters === undefined ||
                    (typeof p.heightMeters === 'number' &&
                        Number.isFinite(p.heightMeters) &&
                        p.heightMeters > 0.2 &&
                        p.heightMeters <= 4))
            );
        case 'studio:setAssemblyHotspots':
            return Array.isArray(p.hotspots) && p.hotspots.length <= 200 && p.hotspots.every(isHotspotEntry);
        case 'studio:loadStagedFurniture':
            return Array.isArray(p.items) && p.items.length <= 60 && p.items.every(isFurniturePayload);
        case 'studio:addFurniture':
            return isFurniturePayload(p);
        case 'studio:updateFurnitureTransform':
            return (
                isId(p.instanceId) &&
                isValidTransform(p.transform) &&
                (p.floorLocked === undefined || typeof p.floorLocked === 'boolean')
            );
        case 'studio:removeFurniture':
            return isId(p.instanceId);
        case 'studio:selectFurniture':
            return p.instanceId === null || isId(p.instanceId);
        case 'studio:snapFurnitureToFloor':
            return isId(p.instanceId);
        case 'studio:setFurnitureVisible':
            return typeof p.visible === 'boolean';
        case 'studio:setGridVisible':
            return typeof p.visible === 'boolean';
        default:
            return (
                [
                    'studio:ping',
                    'studio:getCropBox',
                    'studio:getFloorTilt',
                    'studio:enableSplatPick',
                    'studio:disableSplatPick',
                    'studio:focusActiveRoom',
                    'studio:focusAllRooms'
                ].includes(type) && Object.keys(p).length === 0
            );
    }
};
