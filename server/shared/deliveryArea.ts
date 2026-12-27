/** WGS84 latitude then longitude, without coercing an absent pin to (0,0). */
export function validPoint(lat: unknown, lng: unknown): boolean {
    return typeof lat === 'number' && Number.isFinite(lat) && Math.abs(lat) <= 90 &&
        typeof lng === 'number' && Number.isFinite(lng) && Math.abs(lng) <= 180;
}

export function withinDeliveryRadius(distanceKm: number, radiusKm: number): boolean {
    // Inclusive boundary. Allow only roundoff in converting coordinates to Earth arc length.
    return Number.isFinite(distanceKm) && distanceKm >= 0 && Number.isFinite(radiusKm) &&
        radiusKm > 0 && distanceKm - radiusKm <= 8 * Number.EPSILON * 6371;
}
