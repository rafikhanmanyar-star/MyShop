import {describe, expect, it} from 'vitest';
import {allowsDeliveryPin} from '../hybrid/deliveryPin.js';
import {validateCustomerAgainstBranch} from '../../mobile/src/permissions/deliveryRangeValidator';
import {validPoint} from '../shared/deliveryArea.js';

const lat = 33.6929875, lng = 72.8306719;
const fixture = {latitude: String(lat), longitude: String(lng), max_delivery_radius_km: null, max_delivery_distance_km: null};

describe('delivery pin at a mapped Hybrid branch', () => {
    for (const km of [1, 14.9, 15, 15.000001, 15.1]) {
        it(`compares the unrounded meridian arc at ${km} km on both sides of the branch`, () => {
            for (const direction of [-1, 1]) {
                const y = lat + direction * km * 180 / (6371 * Math.PI);
                // For an arc of longitude held constant the central angle is the latitude difference.
                const arc = Math.abs(y - lat) * Math.PI * 6371 / 180;
                const result = validateCustomerAgainstBranch(y, lng, lat, lng, 15);
                expect(arc).toBeCloseTo(km, 10);
                expect(result.distanceKm).toBeCloseTo(arc, 10);
                expect(result.withinRange).toBe(km <= 15);
                expect(allowsDeliveryPin(fixture, [y, lng])).toBe(km <= 15);
                console.log('radius', km, 'raw', result.distanceKm, 'client and bridge', result.withinRange);
            }
        });
    }
    it('uses a branch override before the tenant default', () => {
        const pin = [lat, lng + 0.1];
        const tenant = {...fixture, max_delivery_radius_km: 5};
        expect(allowsDeliveryPin(tenant,pin)).toBe(false);
        expect(allowsDeliveryPin({...tenant,max_delivery_distance_km:10},pin)).toBe(true);
        expect(allowsDeliveryPin(fixture,[lng,lat])).toBe(false);
    });
    it('rejects malformed pins and missing branch coordinates without changing address-only delivery', () => {
        for (const v of [null, '', ' ', undefined, NaN, Infinity, 92]) {
            expect(validPoint(v, lng)).toBe(false);
            expect(allowsDeliveryPin({...fixture,latitude:v},[lat,lng])).toBe(false);
        }
        for (const pin of [[0], [lat, 181], [NaN, lng], [lat,lng,0]]) expect(allowsDeliveryPin(fixture,pin)).toBe(false);
        expect(allowsDeliveryPin(fixture,null)).toBe(true);
        expect(validPoint(0,0)).toBe(true);
    });
});
