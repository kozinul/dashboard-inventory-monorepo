import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import crypto from 'crypto';
import express from 'express';
import { verifyHermesHMAC } from './hermesAuth.middleware.js';
import { ApiNonce } from '../models/apiNonce.model.js';

// Helper to mock express req/res/next
const mockReqRes = (headers: any, body: any, rawBodyBuffer?: Buffer) => {
    const req: any = {
        method: 'POST',
        baseUrl: '/api/v1',
        path: '/telegram/pairing/link',
        headers,
        body,
        rawBody: rawBodyBuffer || (body ? Buffer.from(JSON.stringify(body)) : Buffer.from(''))
    };

    let statusCode = 200;
    let responseJson: any = null;

    const res: any = {
        status: (code: number) => {
            statusCode = code;
            return res;
        },
        json: (data: any) => {
            responseJson = data;
            return res;
        }
    };

    return { req, res, getStatus: () => statusCode, getJson: () => responseJson };
};

describe('Hermes HMAC Middleware', () => {
    const secret = 'test_hmac_secret_12345';
    process.env.HERMES_HMAC_SECRET = secret;

    it('rejects request when required headers are missing', async () => {
        const { req, res, getStatus, getJson } = mockReqRes({}, { test: true });
        let nextCalled = false;
        
        await verifyHermesHMAC(req, res, () => { nextCalled = true; });

        assert.equal(nextCalled, false);
        assert.equal(getStatus(), 401);
        assert.equal(getJson().error, 'Missing required Hermes HMAC authentication headers');
    });

    it('rejects request when timestamp is outside 300s window', async () => {
        const nowSec = Math.floor(Date.now() / 1000);
        const oldTimestamp = String(nowSec - 400); // 400s ago
        const nonce = crypto.randomBytes(16).toString('hex');

        const { req, res, getStatus, getJson } = mockReqRes({
            'x-hermes-timestamp': oldTimestamp,
            'x-hermes-nonce': nonce,
            'x-hermes-signature': 'fakesig'
        }, { test: true });

        let nextCalled = false;
        await verifyHermesHMAC(req, res, () => { nextCalled = true; });

        assert.equal(nextCalled, false);
        assert.equal(getStatus(), 401);
        assert.equal(getJson().error, 'Request timestamp outside acceptable validity window');
    });

    it('rejects request when rawBody is missing', async () => {
        const nowSec = Math.floor(Date.now() / 1000);
        const nonce = crypto.randomBytes(16).toString('hex');

        const req: any = {
            method: 'POST',
            baseUrl: '/api/v1',
            path: '/telegram/pairing/link',
            headers: {
                'x-hermes-timestamp': String(nowSec),
                'x-hermes-nonce': nonce,
                'x-hermes-signature': 'fakesig'
            },
            body: { test: true },
            rawBody: undefined // Missing rawBody
        };

        let statusCode = 200;
        let responseJson: any = null;
        const res: any = {
            status: (code: number) => { statusCode = code; return res; },
            json: (data: any) => { responseJson = data; return res; }
        };

        let nextCalled = false;
        await verifyHermesHMAC(req, res, () => { nextCalled = true; });

        assert.equal(nextCalled, false);
        assert.equal(statusCode, 401);
        assert.equal(responseJson.error, 'Raw request body not available for HMAC verification');
    });
});
