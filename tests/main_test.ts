import { assertEquals, assertExists } from '$std/assert/mod.ts';
import { generateDeterministicClientHash } from '../lib/hashing.ts';
import { encryptNoteContent } from '../lib/encryption.ts';
import { App } from 'fresh';
import Home from '../routes/index.tsx';
import { State } from '../lib/types/common.ts';

// Test data factory
export class TestDataFactory {
    static createNoteData(overrides?: Partial<typeof TestDataFactory.defaultNoteData>) {
        return {
            ...TestDataFactory.defaultNoteData,
            ...overrides,
        };
    }

    private static readonly defaultNoteData = {
        content: 'This is a test note.',
        password: 'testpassword',
        expiresIn: '1 hour',
    };
}

const testArcSecret = crypto.randomUUID();
Deno.env.set('ARC_SECRET', testArcSecret);

// Test suite for basic HTTP functionality
Deno.test({
    name: 'HTTP - Basic functionality',
    fn: async (t) => {
        const app = new App<State>()
            .get('/', (ctx) => ctx.render(Home()));

        const handler = app.handler();

        await t.step('should return 200 for GET /', async () => {
            const response = await handler(new Request(`http://localhost`));
            assertEquals(response.status, 200);
        });

        await t.step('should return 404 for non-existent route', async () => {
            const response = await handler(new Request(`http://localhost/non-existent`));
            assertEquals(response.status, 404);
        });
    },
    sanitizeResources: false,
    sanitizeOps: false,
});

// Test suite for note operations
Deno.test({
    name: 'Notes - CRUD operations',
    fn: async (t) => {
        const { handler: notesHandler } = await import('../routes/api/notes.ts');
        const { handler: notesIdHandler } = await import('../routes/api/notes/[id].ts');

        const handler = new App<State>()
            .post('/api/notes', async (ctx) => await notesHandler.POST(ctx))
            .post('/api/notes/:id', async (ctx) => await notesIdHandler(ctx))
            .delete('/api/notes/:id', async (ctx) => await notesIdHandler(ctx))
            .handler();

        let apiNoteId: string;
        const testData = TestDataFactory.createNoteData();

        await t.step('should create note via API', async () => {
            const passwordClientHash = await generateDeterministicClientHash(testData.password);
            const encryptedContent = await encryptNoteContent(testData.content, testData.password);

            const response = await handler(
                new Request(`http://localhost/api/notes`, {
                    method: 'POST',
                    body: JSON.stringify({
                        content: encryptedContent.encrypted,
                        iv: encryptedContent.iv,
                        password: passwordClientHash,
                        expiresIn: testData.expiresIn,
                    }),
                    headers: { 'Content-Type': 'application/json' },
                }),
            );

            assertEquals(response.status, 201);

            const data = await response.json();
            assertEquals(data.message, 'Note saved successfully!');
            assertExists(data.noteId, 'Note ID should be present in API response');
            apiNoteId = data.noteId;
        });

        await t.step('should reject password-protected note read without passwordHash', async () => {
            const passwordClientHash = await generateDeterministicClientHash(testData.password);
            const encryptedContent = await encryptNoteContent(testData.content, testData.password);

            const createResponse = await handler(
                new Request(`http://localhost/api/notes`, {
                    method: 'POST',
                    body: JSON.stringify({
                        content: encryptedContent.encrypted,
                        iv: encryptedContent.iv,
                        password: passwordClientHash,
                        expiresIn: testData.expiresIn,
                    }),
                    headers: { 'Content-Type': 'application/json' },
                }),
            );

            assertEquals(createResponse.status, 201);
            const createData = await createResponse.json();
            const protectedNoteId = createData.noteId;
            assertExists(protectedNoteId, 'Note ID should be present in API response');

            const unauthorizedResponse = await handler(
                new Request(`http://localhost/api/notes/${protectedNoteId}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                }),
            );

            assertEquals(unauthorizedResponse.status, 403);
            assertEquals(unauthorizedResponse.headers.get('Content-Type'), 'application/json');
            const unauthorizedBody = await unauthorizedResponse.json();
            assertEquals(typeof unauthorizedBody.message, 'string');

            const authorizedResponse = await handler(
                new Request(`http://localhost/api/notes/${protectedNoteId}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ passwordHash: passwordClientHash }),
                }),
            );

            assertEquals(authorizedResponse.status, 200);
        });

        await t.step('should require authKeyHash for passwordless note fetch and delete', async () => {
            const authKey = 'testAuthKey123456';
            const authKeyHash = await generateDeterministicClientHash(authKey);
            const encryptedContent = await encryptNoteContent(testData.content, authKey);

            const createResponse = await handler(
                new Request(`http://localhost/api/notes`, {
                    method: 'POST',
                    body: JSON.stringify({
                        content: encryptedContent.encrypted,
                        iv: encryptedContent.iv,
                        authKeyHash,
                        expiresIn: testData.expiresIn,
                        manualDeletion: true,
                    }),
                    headers: { 'Content-Type': 'application/json' },
                }),
            );

            assertEquals(createResponse.status, 201);
            const createData = await createResponse.json();
            const gatedNoteId = createData.noteId;
            assertExists(gatedNoteId, 'Note ID should be present in API response');

            // Fetch without the auth-key verifier must be rejected.
            const unauthorizedFetch = await handler(
                new Request(`http://localhost/api/notes/${gatedNoteId}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                }),
            );
            assertEquals(unauthorizedFetch.status, 403);

            // Fetch with the correct verifier succeeds.
            const authorizedFetch = await handler(
                new Request(`http://localhost/api/notes/${gatedNoteId}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ authKeyHash }),
                }),
            );
            assertEquals(authorizedFetch.status, 200);

            // Delete without the auth-key verifier must be rejected.
            const unauthorizedDelete = await handler(
                new Request(`http://localhost/api/notes/${gatedNoteId}`, {
                    method: 'DELETE',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                }),
            );
            assertEquals(unauthorizedDelete.status, 403);

            // Delete with the correct verifier succeeds.
            const authorizedDelete = await handler(
                new Request(`http://localhost/api/notes/${gatedNoteId}`, {
                    method: 'DELETE',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ authKeyHash }),
                }),
            );
            assertEquals(authorizedDelete.status, 200);
        });

        await t.step('should retrieve note by ID', async () => {
            const passwordHash = await generateDeterministicClientHash(testData.password);
            const response = await handler(
                new Request(`http://localhost/api/notes/${apiNoteId}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ passwordHash }),
                }),
            );

            const data = await response.json();
            assertExists(data.id, 'Note ID should be present in response');
            assertEquals(response.status, 200);
        });

        await t.step('should reject API request with missing content', async () => {
            const response = await handler(
                new Request(`http://localhost/api/notes`, {
                    method: 'POST',
                    body: JSON.stringify({
                        // Missing content
                        password: 'test123',
                        expiresIn: '1 hour',
                    }),
                    headers: { 'Content-Type': 'application/json' },
                }),
            );

            assertEquals(response.status >= 400, true);
        });

        await t.step('should reject API request with invalid JSON', async () => {
            const response = await handler(
                new Request(`http://localhost/api/notes`, {
                    method: 'POST',
                    body: 'invalid json',
                    headers: { 'Content-Type': 'application/json' },
                }),
            );

            assertEquals(response.status >= 400, true);
        });
    },
    sanitizeResources: false,
    sanitizeOps: false,
});

Deno.test({
    name: 'CSP - the browser may never submit the note form itself',
    fn: async () => {
        const { app } = await import('../main.ts');
        // File-system routes only exist in a build, so add a route behind the real middleware.
        const handler = app.get('/csp-test', () => new Response()).handler();
        const response = await handler(new Request('http://localhost/csp-test'));
        const policy = response.headers.get('Content-Security-Policy') ?? '';
        const formActions = policy.split('; ').filter((directive) => directive.startsWith('form-action'));
        assertEquals(formActions, ["form-action 'none'"]);
    },
    sanitizeResources: false,
    sanitizeOps: false,
});
