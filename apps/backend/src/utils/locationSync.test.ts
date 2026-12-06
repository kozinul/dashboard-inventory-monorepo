import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { Location } from '../models/location.model.js';
import {
    LocationResolutionError,
    resolveLocationSnapshot,
} from './locationSync.js';

type LocationFixture = {
    _id: mongoose.Types.ObjectId;
    name: string;
    type: string;
    parentId: mongoose.Types.ObjectId | null;
    description?: string;
    status: 'Active' | 'Inactive' | 'Maintenance';
};

const originalFindById = Location.findById;
const originalSave = Location.prototype.save;
let saveCalls = 0;

function fixture(
    name: string,
    options: Partial<Omit<LocationFixture, '_id' | 'name'>> = {}
): LocationFixture {
    return {
        _id: new mongoose.Types.ObjectId(),
        name,
        type: 'Room',
        parentId: null,
        description: `${name} description`,
        status: 'Active',
        ...options,
    };
}

function installReadOnlyFixtures(fixtures: LocationFixture[]): void {
    const byId = new Map(fixtures.map((location) => [location._id.toString(), location]));
    (Location.findById as unknown as (id: string) => Promise<LocationFixture | null>) = async (id: string) =>
        byId.get(id.toString()) || null;
    (Location.prototype.save as unknown as () => Promise<unknown>) = async () => {
        saveCalls += 1;
        throw new Error('Unexpected database write in resolver test');
    };
}

function expectResolutionError(
    error: unknown,
    code: LocationResolutionError['code']
): asserts error is LocationResolutionError {
    assert.ok(error instanceof LocationResolutionError);
    assert.equal(error.code, code);
}

afterEach(() => {
    Location.findById = originalFindById;
    Location.prototype.save = originalSave;
    saveCalls = 0;
});

describe('resolveLocationSnapshot', () => {
    it('resolves an Active location with a valid hierarchy', async () => {
        const building = fixture('Building', { type: 'Building' });
        const room = fixture('Room A', { parentId: building._id });
        installReadOnlyFixtures([building, room]);

        const result = await resolveLocationSnapshot(room._id, { context: 'new-placement' });

        assert.equal(result.locationId.toString(), room._id.toString());
        assert.equal(result.location, 'Room A');
        assert.equal(result.locationDetail, 'Room A description');
        assert.equal(result.building, 'Building');
        assert.deepEqual(result.hierarchy.map(String), [String(room._id), String(building._id)]);
    });

    it('allows an Inactive location for existing-reference', async () => {
        const location = fixture('Inactive Room', { status: 'Inactive' });
        installReadOnlyFixtures([location]);

        const result = await resolveLocationSnapshot(location._id, { context: 'existing-reference' });

        assert.equal(result.status, 'Inactive');
    });

    it('allows a Maintenance location for existing-reference', async () => {
        const location = fixture('Maintenance Room', { status: 'Maintenance' });
        installReadOnlyFixtures([location]);

        const result = await resolveLocationSnapshot(location._id, { context: 'existing-reference' });

        assert.equal(result.status, 'Maintenance');
    });

    it('rejects an Inactive location for new-placement', async () => {
        const location = fixture('Inactive Room', { status: 'Inactive' });
        installReadOnlyFixtures([location]);

        await assert.rejects(
            resolveLocationSnapshot(location._id, { context: 'new-placement' }),
            (error: unknown) => {
                expectResolutionError(error, 'LOCATION_STATUS_INVALID');
                return true;
            }
        );
    });

    it('rejects a Maintenance location for new-placement', async () => {
        const location = fixture('Maintenance Room', { status: 'Maintenance' });
        installReadOnlyFixtures([location]);

        await assert.rejects(
            resolveLocationSnapshot(location._id, { context: 'new-placement' }),
            (error: unknown) => {
                expectResolutionError(error, 'LOCATION_STATUS_INVALID');
                return true;
            }
        );
    });

    it('rejects an invalid Location ID', async () => {
        await assert.rejects(
            resolveLocationSnapshot('not-an-object-id'),
            (error: unknown) => {
                expectResolutionError(error, 'INVALID_LOCATION_ID');
                return true;
            }
        );
    });

    it('rejects a Location that is not found', async () => {
        installReadOnlyFixtures([]);

        await assert.rejects(
            resolveLocationSnapshot(new mongoose.Types.ObjectId()),
            (error: unknown) => {
                expectResolutionError(error, 'LOCATION_NOT_FOUND');
                return true;
            }
        );
    });

    it('rejects a missing parent Location', async () => {
        const location = fixture('Orphan Room', { parentId: new mongoose.Types.ObjectId() });
        installReadOnlyFixtures([location]);

        await assert.rejects(
            resolveLocationSnapshot(location._id),
            (error: unknown) => {
                expectResolutionError(error, 'LOCATION_PARENT_NOT_FOUND');
                return true;
            }
        );
    });

    it('rejects a circular hierarchy', async () => {
        const first = fixture('First');
        const second = fixture('Second', { parentId: first._id });
        first.parentId = second._id;
        installReadOnlyFixtures([first, second]);

        await assert.rejects(
            resolveLocationSnapshot(first._id),
            (error: unknown) => {
                expectResolutionError(error, 'LOCATION_HIERARCHY_CYCLE');
                return true;
            }
        );
    });

    it('rejects a hierarchy exceeding 32 parent levels', async () => {
        const chain: LocationFixture[] = [];
        let parentId: mongoose.Types.ObjectId | null = null;
        for (let index = 0; index < 34; index += 1) {
            const location = fixture(`Level ${index}`, { parentId });
            chain.push(location);
            parentId = location._id;
        }
        installReadOnlyFixtures(chain);

        await assert.rejects(
            resolveLocationSnapshot(chain[chain.length - 1]._id),
            (error: unknown) => {
                expectResolutionError(error, 'LOCATION_HIERARCHY_TOO_DEEP');
                return true;
            }
        );
    });

    it('resolves a Location without a parent as its own building', async () => {
        const root = fixture('Root Location', { parentId: null });
        installReadOnlyFixtures([root]);

        const result = await resolveLocationSnapshot(root._id);

        assert.equal(result.building, 'Root Location');
        assert.deepEqual(result.hierarchy.map(String), [String(root._id)]);
    });

    it('uses the selected Location snapshot and top-level hierarchy name', async () => {
        const building = fixture('BNDCC 1', {
            type: 'Building',
            description: 'Building description',
        });
        const floor = fixture('Ground Floor', {
            type: 'Floor',
            parentId: building._id,
            description: 'Floor description',
        });
        const room = fixture('Server Room', {
            parentId: floor._id,
            description: 'Server room description',
        });
        installReadOnlyFixtures([building, floor, room]);

        const result = await resolveLocationSnapshot(room._id);

        assert.equal(result.location, 'Server Room');
        assert.equal(result.locationDetail, 'Server room description');
        assert.equal(result.building, 'BNDCC 1');
    });

    it('does not perform database writes', async () => {
        const location = fixture('Read Only Location');
        installReadOnlyFixtures([location]);
        const before = JSON.stringify(location);

        await resolveLocationSnapshot(location._id);

        assert.equal(saveCalls, 0);
        assert.equal(JSON.stringify(location), before);
    });
});
