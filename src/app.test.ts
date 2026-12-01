import { Express, NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./models/spainantennasModel', () => ({
  default: {
    create: vi.fn(),
    find: vi.fn(),
    countDocuments: vi.fn(),
    findById: vi.fn(),
    updateOne: vi.fn(),
    exists: vi.fn(),
    aggregate: vi.fn()
  }
}));

// Writes need a token: let every request through as a logged-in user, unless a test
// sets auth.deny to see what happens before protect lets a request in
const auth = vi.hoisted(() => ({ deny: false }));
vi.mock('./controllers/authController', () => ({
  protect: (req: Request, res: Response, next: NextFunction) => {
    if (auth.deny) {
      res.status(401).json({ status: 'fail', message: 'You are not logged in!' });
      return;
    }
    next();
  }
}));

const ORIGIN = 'http://localhost:3000';
const RATE_LIMIT = 3;

const placement = (i: number) => ({
  _id: `507f1f77bcf86cd7994390${String(i).padStart(2, '0')}`,
  status: 'active',
  siteOperator: 'Cellnex',
  location: { lat: 40.4168, lon: -3.7038, altM: 657 },
  postcode: '28001',
  transmitters: [],
  lastUpdate: '2026-11-16T10:00:00.000Z',
  source: 'Ministry station data'
});

let app: Express;
let model: {
  create: ReturnType<typeof vi.fn>;
  find: ReturnType<typeof vi.fn>;
  countDocuments: ReturnType<typeof vi.fn>;
  findById: ReturnType<typeof vi.fn>;
  updateOne: ReturnType<typeof vi.fn>;
  exists: ReturnType<typeof vi.fn>;
  aggregate: ReturnType<typeof vi.fn>;
};
let lean: ReturnType<typeof vi.fn>;

/**
 * app.ts reads env when it loads, so each test stubs env, then imports fresh modules
 * (fresh rate limit store included).
 */
beforeEach(async () => {
  vi.stubEnv('CORS_WHITELIST', ORIGIN);
  vi.stubEnv('RATELIMIT_MAXCONNECTIONS', String(RATE_LIMIT));
  vi.stubEnv('RATELIMIT_WINDOWMS', '900000');
  vi.stubEnv('DEFAULT_PERPAGE', '20');
  vi.stubEnv('MAX_PERPAGE', '100');
  vi.stubEnv('IMPORT_MAX_SIZE_MB', '1');
  auth.deny = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.resetModules();

  app = (await import('./app')).default;
  model = (await import('./models/spainantennasModel')).default as unknown as typeof model;

  // find().lean() resolves for the lists; the export reads find().lean().cursor()
  lean = vi.fn().mockImplementation(() => {
    const docs = [placement(1), placement(2)];
    return Object.assign(Promise.resolve([placement(1)]), {
      cursor: () => ({
        next: async () => docs.shift() ?? null,
        close: async () => undefined
      })
    });
  });
  const query = { sort: vi.fn(), skip: vi.fn(), limit: vi.fn(), lean };
  query.sort.mockReturnValue(query);
  query.skip.mockReturnValue(query);
  query.limit.mockReturnValue(query);
  model.find.mockReturnValue(query);
  model.countDocuments.mockResolvedValue(1);
  model.create.mockImplementation(async (doc: object) => ({ _id: placement(1)._id, ...doc }));
});

describe('helmet', () => {
  it('sets security headers and hides x-powered-by', async () => {
    const res = await request(app).get('/healthcheck');

    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('rate limit', () => {
  it('answers 429 JSON with RateLimit headers once the limit is reached', async () => {
    for (let i = 0; i < RATE_LIMIT; i++) {
      const ok = await request(app).get('/api/v1/placement');
      expect(ok.status).toBe(200);
      expect(ok.headers.ratelimit).toBeDefined();
      expect(ok.headers['ratelimit-policy']).toBeDefined();
    }

    const res = await request(app).get('/api/v1/placement');

    expect(res.status).toBe(429);
    expect(res.body).toEqual({
      status: 'fail',
      message: 'Too many requests, please try again later'
    });
    expect(res.headers['retry-after']).toBeDefined();
    expect(res.headers['x-ratelimit-limit']).toBeUndefined();
  });

  it('counts unknown /api routes too, but never /healthcheck', async () => {
    for (let i = 0; i < RATE_LIMIT; i++) {
      expect((await request(app).get('/api/v1/nope')).status).toBe(404);
    }
    expect((await request(app).get('/api/v1/placement')).status).toBe(429);

    for (let i = 0; i < RATE_LIMIT + 2; i++) {
      expect((await request(app).get('/healthcheck')).status).toBe(200);
    }
  });

  it('keys clients by the X-Forwarded-For address set by the proxy (trust proxy 1)', async () => {
    for (let i = 0; i < RATE_LIMIT; i++) {
      await request(app).get('/api/v1/placement').set('X-Forwarded-For', '203.0.113.1');
    }

    const limited = await request(app)
      .get('/api/v1/placement')
      .set('X-Forwarded-For', '203.0.113.1');
    const other = await request(app).get('/api/v1/placement').set('X-Forwarded-For', '203.0.113.2');

    expect(limited.status).toBe(429);
    expect(other.status).toBe(200);
  });

  it('carries CORS headers on a 429', async () => {
    for (let i = 0; i < RATE_LIMIT; i++) {
      await request(app).get('/api/v1/placement');
    }

    const res = await request(app).get('/api/v1/placement').set('Origin', ORIGIN);

    expect(res.status).toBe(429);
    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
  });
});

describe('cors', () => {
  it('exposes the rate limit headers to whitelisted origins', async () => {
    const res = await request(app).get('/api/v1/placement').set('Origin', ORIGIN);

    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(res.headers['access-control-expose-headers']).toBe(
      'RateLimit,RateLimit-Policy,Retry-After'
    );
  });
});

describe('compression', () => {
  it('gzips large responses when the client accepts it', async () => {
    lean.mockResolvedValue(Array.from({ length: 20 }, (_, i) => placement(i)));

    const res = await request(app).get('/api/v1/placement').set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.body.results).toHaveLength(20);
  });

  it('leaves small responses uncompressed', async () => {
    const res = await request(app).get('/healthcheck').set('Accept-Encoding', 'gzip');

    expect(res.headers['content-encoding']).toBeUndefined();
  });
});

describe('mongo sanitize', () => {
  it('replaces $ in query values with _', async () => {
    await request(app).get('/api/v1/placement').query({ stationName: 'Ca$h' });

    const filter = model.find.mock.calls[0][0];
    expect(filter.transmitters.$elemMatch.stationName.test('Ca_h FM')).toBe(true);
    expect(filter.transmitters.$elemMatch.stationName.source).not.toContain('$');
  });

  it('replaces $ in body values with _ and keeps newlines', async () => {
    const res = await request(app).post('/api/v1/placement').send({
      status: 'active',
      siteOperator: 'Ca$h Towers',
      location: {},
      source: 'line one\nline two'
    });

    expect(res.status).toBe(201);
    expect(model.create).toHaveBeenCalledWith(
      expect.objectContaining({ siteOperator: 'Ca_h Towers', source: 'line one\nline two' })
    );
  });

  it('turns $ operator keys into unknown fields, rejected with 400', async () => {
    const res = await request(app).post('/api/v1/placement').send({
      status: 'active',
      siteOperator: 'Cellnex',
      location: {},
      source: 'manual',
      $where: '1'
    });

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([expect.objectContaining({ msg: 'Unknown field(s): _where' })]);
    expect(model.create).not.toHaveBeenCalled();
  });
});

describe('fallbacks', () => {
  it('keeps the JSON 404 and malformed-body responses', async () => {
    const notFound = await request(app).get('/nope');
    expect(notFound.status).toBe(404);
    expect(notFound.body).toEqual({ status: 'fail', message: "Can't find /nope on this server" });

    const malformed = await request(app)
      .post('/api/v1/placement')
      .set('Content-Type', 'application/json')
      .send('{"status":');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({ status: 'fail', message: 'Invalid JSON body' });
  });

  it('allows only GET on /transmitter', async () => {
    const res = await request(app).post('/api/v1/transmitter').send({});
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET');
    expect(res.body).toEqual({ status: 'fail', message: 'Method not allowed' });
  });
});

describe('export', () => {
  const EXPORT_URL = '/api/v1/export';

  it('downloads the placements as a JSON attachment', async () => {
    const res = await request(app).get(`${EXPORT_URL}?technology=FM,DAB%2B&compact=true`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename=spainantennas-export-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.json$/
    );
    expect(res.text).toBe(JSON.stringify([placement(1), placement(2)]));
    expect(model.find).toHaveBeenCalledWith({
      transmitters: { $elemMatch: { technology: { $in: ['FM', 'DAB+'] } } }
    });
  });

  it('answers 401 from protect', async () => {
    auth.deny = true;
    const res = await request(app).get(EXPORT_URL);

    expect(res.status).toBe(401);
    expect(model.find).not.toHaveBeenCalled();
  });

  it('rejects unknown query parameters', async () => {
    const res = await request(app).get(`${EXPORT_URL}?page=1`);

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([
      expect.objectContaining({ msg: 'Unknown query parameter(s): page' })
    ]);
  });

  it('allows only GET', async () => {
    const res = await request(app).post(EXPORT_URL).send({});

    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET');
  });
});

describe('stats', () => {
  const STATS_URL = '/api/v1/stats';

  it('counts placements without a token', async () => {
    auth.deny = true;
    model.countDocuments.mockResolvedValue(23);

    const res = await request(app).get(`${STATS_URL}?status=active&technology=FM,DAB%2B`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'success', totalCount: 23 });
    expect(model.countDocuments).toHaveBeenCalledWith({
      status: { $in: ['active'] },
      transmitters: { $elemMatch: { technology: { $in: ['FM', 'DAB+'] } } }
    });
  });

  it('rejects unknown query parameters', async () => {
    const res = await request(app).get(`${STATS_URL}?page=1`);

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([
      expect.objectContaining({ msg: 'Unknown query parameter(s): page' })
    ]);
    expect(model.countDocuments).not.toHaveBeenCalled();
  });

  it('allows only GET', async () => {
    const res = await request(app).post(STATS_URL).send({});

    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET');
  });
});

describe('map', () => {
  const MAP_URL = '/api/v1/map';
  const ID = '507f1f77bcf86cd799439011';

  beforeEach(() => {
    model.aggregate.mockResolvedValue([
      { _id: ID, lon: -3.5063, lat: 40.3113, technologies: ['TDT'] }
    ]);
  });

  it('returns located placements as GeoJSON without a token', async () => {
    auth.deny = true;

    const res = await request(app).get(`${MAP_URL}?technology=TDT`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body).toEqual({
      status: 'success',
      total: 1,
      data: {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-3.5063, 40.3113] },
            properties: { id: ID, technologies: ['TDT'] }
          }
        ]
      }
    });
    expect(model.aggregate.mock.calls[0][0][0]).toEqual({
      $match: {
        transmitters: { $elemMatch: { technology: { $in: ['TDT'] } } },
        'location.lat': { $ne: null }
      }
    });
  });

  it('is cacheable for 5 minutes and revalidates with its ETag', async () => {
    const first = await request(app).get(MAP_URL);

    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('public, max-age=300');
    expect(first.headers.etag).toBeDefined();

    const second = await request(app).get(MAP_URL).set('If-None-Match', first.headers.etag);

    expect(second.status).toBe(304);
    expect(second.text).toBe('');
  });

  it('rejects unknown query parameters', async () => {
    const res = await request(app).get(`${MAP_URL}?perPage=100`);

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([
      expect.objectContaining({ msg: 'Unknown query parameter(s): perPage' })
    ]);
    expect(res.headers['cache-control']).toBeUndefined();
    expect(model.aggregate).not.toHaveBeenCalled();
  });

  it('allows only GET', async () => {
    const res = await request(app).post(MAP_URL).send({});

    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET');
  });
});

describe('update transmitter', () => {
  const PLACEMENT_ID = '507f1f77bcf86cd799439011';
  const TRANSMITTER_ID = '507f1f77bcf86cd799439012';
  const URL = `/api/v1/transmitter/${PLACEMENT_ID}/${TRANSMITTER_ID}`;
  const body = {
    type: 'radio',
    technology: 'FM',
    frequencykHz: 88200,
    stationName: 'Radio Nacional',
    broadcaster: 'RTVE',
    powerKw: 10,
    source: 'Ministry FM list'
  };

  it('updates the transmitter and answers 200 with it', async () => {
    model.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });

    const res = await request(app).put(URL).send(body);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'success',
      data: { transmitter: { _id: TRANSMITTER_ID, ...body } }
    });
    expect(model.updateOne).toHaveBeenCalledOnce();
  });

  it('answers 401 from protect', async () => {
    auth.deny = true;

    const res = await request(app).put(URL).send(body);

    expect(res.status).toBe(401);
    expect(model.updateOne).not.toHaveBeenCalled();
  });

  it('answers 400 on an invalid transmitterId', async () => {
    const res = await request(app).put(`/api/v1/transmitter/${PLACEMENT_ID}/abc`).send(body);

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([
      expect.objectContaining({ path: 'transmitterId', location: 'params' })
    ]);
    expect(model.updateOne).not.toHaveBeenCalled();
  });

  it('answers 404 when the transmitter does not exist', async () => {
    model.updateOne.mockResolvedValue({ matchedCount: 0, modifiedCount: 0 });
    model.exists.mockResolvedValue({ _id: PLACEMENT_ID });

    const res = await request(app).put(URL).send(body);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'fail', message: 'No transmitter found with that ID' });
  });
});

describe('delete transmitter', () => {
  const PLACEMENT_ID = '507f1f77bcf86cd799439011';
  const TRANSMITTER_ID = '507f1f77bcf86cd799439012';
  const URL = `/api/v1/transmitter/${PLACEMENT_ID}/${TRANSMITTER_ID}`;

  it('deletes the transmitter and answers 204', async () => {
    const subdoc = { deleteOne: vi.fn() };
    const save = vi.fn().mockResolvedValue(undefined);
    model.findById.mockResolvedValue({ transmitters: { id: () => subdoc }, save });

    const res = await request(app).delete(URL);

    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(model.findById).toHaveBeenCalledWith(PLACEMENT_ID);
    expect(subdoc.deleteOne).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
  });

  it('answers 401 from protect', async () => {
    auth.deny = true;

    const res = await request(app).delete(URL);

    expect(res.status).toBe(401);
    expect(model.findById).not.toHaveBeenCalled();
  });

  it.each(['get', 'post', 'patch'] as const)(
    'allows only PUT and DELETE (%s -> 405)',
    async (method) => {
      const res = await request(app)[method](URL);

      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('PUT, DELETE');
      expect(res.body).toEqual({ status: 'fail', message: 'Method not allowed' });
    }
  );
});

describe('placement import', () => {
  const IMPORT_URL = '/api/v1/placement/import';
  const emptyArray = Buffer.from('[]');
  const asJson = { filename: 'data.json', contentType: 'application/json' };

  it('imports an uploaded application/json file', async () => {
    const res = await request(app).post(IMPORT_URL).attach('file', emptyArray, asJson);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'success', inserted: 0, failed: 0, errors: [] });
  });

  it('is not caught by /placement/:id', async () => {
    const res = await request(app).put(IMPORT_URL).send({});

    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('POST');
  });

  it('answers 401 from protect before reading the upload', async () => {
    auth.deny = true;

    const res = await request(app)
      .post(IMPORT_URL)
      .attach('file', emptyArray, { filename: 'data.json', contentType: 'text/plain' });

    expect(res.status).toBe(401);
  });

  it('rejects a bad query before reading the upload', async () => {
    const res = await request(app)
      .post(IMPORT_URL)
      .query({ dryRun: 'yes' })
      .attach('file', emptyArray, { filename: 'data.json', contentType: 'text/plain' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ status: 'fail', message: 'Invalid input data' });
  });

  it('answers 415 when the file is not application/json', async () => {
    const res = await request(app).post(IMPORT_URL).attach('file', emptyArray, {
      filename: 'data.json',
      contentType: 'application/octet-stream'
    });

    expect(res.status).toBe(415);
    expect(res.body).toEqual({ status: 'fail', message: 'File must be application/json' });
  });

  it('answers 413 when the file is over IMPORT_MAX_SIZE_MB', async () => {
    const big = Buffer.alloc(1024 * 1024 + 1, ' ');

    const res = await request(app).post(IMPORT_URL).attach('file', big, asJson);

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ status: 'fail', message: 'File too large' });
  });

  it('accepts a file of exactly IMPORT_MAX_SIZE_MB', async () => {
    const exact = Buffer.concat([emptyArray, Buffer.alloc(1024 * 1024 - 2, ' ')]);

    const res = await request(app).post(IMPORT_URL).attach('file', exact, asJson);

    expect(res.status).toBe(200);
  });

  it.each([
    [
      'a text field',
      (req: request.Test) => req.field('note', 'x').attach('file', emptyArray, asJson),
      'Only the "file" field is allowed'
    ],
    [
      'a file in another field',
      (req: request.Test) => req.attach('upload', emptyArray, asJson),
      'Unexpected file field; send the file in field "file"'
    ],
    [
      'two files',
      (req: request.Test) =>
        req.attach('file', emptyArray, asJson).attach('file', emptyArray, asJson),
      'Only one file may be uploaded'
    ]
  ])('answers 400 on %s', async (_label, build, message) => {
    const res = await build(request(app).post(IMPORT_URL));

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'fail', message });
  });

  it('answers 400 on a malformed multipart body', async () => {
    const res = await request(app)
      .post(IMPORT_URL)
      .set('Content-Type', 'multipart/form-data; boundary=xyz')
      .send('--xyz\r\nContent-Disposition: form-data; name="file"; filename="a.json"\r\n');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'fail', message: 'Invalid multipart body' });
  });

  it('answers 400 when no file is sent', async () => {
    const res = await request(app).post(IMPORT_URL).send([]);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'fail', message: 'No file uploaded' });
  });
});
