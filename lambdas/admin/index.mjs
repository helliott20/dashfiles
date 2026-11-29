// dashfiles-admin: /f/admin/{proxy+}
//   GET    files               list every file, flagged `missing` when S3 has no object for it
//   GET    download/{fileId}   redirect to the file without counting a download
//   DELETE delete/{fileId}     delete the object and its record

import { timingSafeEqual } from 'node:crypto';
import { S3Client, ListObjectsV2Command, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, GetCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';

const REGION = process.env.AWS_REGION || 'eu-north-1';
const BUCKET_NAME = process.env.BUCKET_NAME;
const TABLE_NAME = process.env.TABLE_NAME;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const EXPIRY_DAYS = Number(process.env.EXPIRY_DAYS || 0);

const s3 = new S3Client({ region: REGION });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Password, x-admin-password, Accept, Accept-Language, Accept-Encoding',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS, PUT',
    'Access-Control-Max-Age': '86400',
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
};
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });

function passwordOk(given) {
    if (!ADMIN_PASSWORD || typeof given !== 'string') return false;
    const a = Buffer.from(given), b = Buffer.from(ADMIN_PASSWORD);
    return a.length === b.length && timingSafeEqual(a, b);
}

async function scanAll() {
    const items = [];
    let ExclusiveStartKey;
    do {
        const res = await ddb.send(new ScanCommand({ TableName: TABLE_NAME, ExclusiveStartKey }));
        items.push(...(res.Items || []));
        ExclusiveStartKey = res.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
}

async function listAllObjects() {
    const objects = new Map();
    let ContinuationToken;
    do {
        const res = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET_NAME, ContinuationToken }));
        for (const o of res.Contents || []) objects.set(o.Key, o.Size || 0);
        ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return objects;
}

export const handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') return reply(200, { message: 'CORS preflight OK' });

    const h = event.headers || {};
    const given = h['X-Admin-Password'] || h['x-admin-password'] || h['Authorization'] || h['authorization'];
    if (!passwordOk(given)) return reply(401, { error: 'Invalid admin password' });

    const path = event.pathParameters?.proxy || '';
    const method = event.httpMethod;

    try {
        if (path === 'files' && method === 'GET') {
            const [items, objects] = await Promise.all([scanAll(), listAllObjects()]);
            const bucketSize = [...objects.values()].reduce((a, b) => a + b, 0);
            const files = items.map((f) => ({
                ...f,
                missing: !objects.has(f.s3Key),
                expiresAt: EXPIRY_DAYS > 0 && f.uploadDate ? new Date(new Date(f.uploadDate).getTime() + EXPIRY_DAYS * 86400000).toISOString() : null,
            }));
            return reply(200, {
                success: true, files, count: files.length, bucketSize,
                missingCount: files.filter((f) => f.missing).length,
                message: 'Files loaded successfully',
            });
        }

        if (path.startsWith('download/') && method === 'GET') {
            const fileId = path.slice('download/'.length);
            const { Item } = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { fileId } }));
            if (!Item) return reply(404, { error: 'File not found', fileId });
            const name = Item.originalName || `file_${fileId}`;
            const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
            const url = await getSignedUrl(s3, new GetObjectCommand({
                Bucket: BUCKET_NAME, Key: Item.s3Key,
                ResponseContentDisposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
                ResponseContentType: Item.contentType || 'application/octet-stream',
            }), { expiresIn: 300 });
            return { statusCode: 302, headers: { 'Access-Control-Allow-Origin': '*', Location: url, 'Cache-Control': 'no-cache' }, body: JSON.stringify({ downloadUrl: url }) };
        }

        if (path.startsWith('delete/') && method === 'DELETE') {
            const fileId = path.slice('delete/'.length);
            const { Item } = await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key: { fileId } }));
            if (Item) {
                try { await s3.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: Item.s3Key })); }
                catch (e) { console.warn('S3 delete warning:', e.message); }
                await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { fileId } }));
            }
            return reply(200, { success: true, message: 'File deleted successfully', fileId });
        }

        return reply(404, { error: 'Admin endpoint not found', path, method });
    } catch (error) {
        console.error('Admin API error:', error);
        return reply(500, { error: 'Internal server error' });
    }
};
