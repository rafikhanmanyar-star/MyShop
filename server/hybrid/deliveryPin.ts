import {effectiveBranchMaxDeliveryKm, tenantDefaultKmFromMobileSettings} from '../services/mobileOrderBranchRouting.js';
import {haversineDistanceKm} from '../utils/haversine.js';
import {validPoint, withinDeliveryRadius} from '../shared/deliveryArea.js';

type Area = {
    latitude: unknown;
    longitude: unknown;
    max_delivery_distance_km: unknown;
    max_delivery_radius_km: unknown;
};

function coordinate(value: unknown): number {
    return typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
}

export function allowsDeliveryPin(area: Area, pin: readonly number[] | null): boolean {
    // Preserve the existing address-only Hybrid path. Never trust a supplied distance or branch.
    if (pin === null) return true;
    const lat = coordinate(area.latitude);
    const lng = coordinate(area.longitude);
    if (!validPoint(lat, lng) || pin.length !== 2 || !validPoint(pin[0], pin[1])) return false;
    const radius = effectiveBranchMaxDeliveryKm(area.max_delivery_distance_km,
        tenantDefaultKmFromMobileSettings(area.max_delivery_radius_km));
    return withinDeliveryRadius(haversineDistanceKm(pin[0], pin[1], lat, lng), radius);
}
