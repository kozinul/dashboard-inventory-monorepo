import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import mongoose from 'mongoose';
import { activeAssignmentFilter, isActiveAssignmentStatus } from './assignmentStatus.js';

describe('Assignment active-status policy', () => {
    it('treats assigned and maintenance as active', () => {
        assert.equal(isActiveAssignmentStatus('assigned'), true);
        assert.equal(isActiveAssignmentStatus('maintenance'), true);
    });

    it('does not treat returned or unknown statuses as active', () => {
        assert.equal(isActiveAssignmentStatus('returned'), false);
        assert.equal(isActiveAssignmentStatus('deleted'), false);
        assert.equal(isActiveAssignmentStatus(''), false);
    });

    it('builds one filter that excludes deleted assignments', () => {
        const assetId = new mongoose.Types.ObjectId();
        assert.deepEqual(activeAssignmentFilter(assetId), {
            assetId,
            status: { $in: ['assigned', 'maintenance'] },
            isDeleted: { $ne: true }
        });
        assert.deepEqual(activeAssignmentFilter(), {
            status: { $in: ['assigned', 'maintenance'] },
            isDeleted: { $ne: true }
        });
    });
});
