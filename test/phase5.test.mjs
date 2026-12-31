import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { frameSignature, seamScore, pickBestSeam } from '../dist/assemble.js';
import { ffmpegBin, ffprobeBin } from '../dist/ffmpeg.js';
import { accountMismatch, accountError } from '../dist/account.js';
import { walkGrid } from '../dist/flow/grid.js';
import { closePromoDialogs } from '../dist/promo.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('assemble.js', () => {
  it('frameSignature returns correct luma and grad arrays', () => {
    // Simple 2x2 grayscale image: [10, 20, 30, 40]
    const gray = [10, 20, 30, 40];
    const width = 2, height = 2;
    const sig = frameSignature(gray, width, height);
    assert.ok(Array.isArray(sig.luma), 'luma is array');
    assert.ok(Array.isArray(sig.grad), 'grad is array');
    assert.equal(sig.luma.length, 4);
    assert.equal(sig.grad.length, 4);
    assert.equal(typeof sig.luma[0], 'number');
    assert.equal(typeof sig.grad[0], 'number');
  });

  it('seamScore returns 0 for identical, higher for different', () => {
    const sigA = { luma: [1, 2, 3], grad: [4, 5, 6] };
    const sigB = { luma: [1, 2, 3], grad: [4, 5, 6] };
    const sigC = { luma: [10, 20, 30], grad: [40, 50, 60] };
    assert.equal(seamScore(sigA, sigB), 0);
    assert.ok(seamScore(sigA, sigC) > 0);
  });

  it('pickBestSeam picks index 1 when candidates[1] matches prev closely', () => {
    const prev = { luma: [1, 2, 3], grad: [4, 5, 6] };
    const candidates = [
      { luma: [10, 20, 30], grad: [40, 50, 60] },
      { luma: [1, 2, 3], grad: [4, 5, 6] },
      { luma: [5, 6, 7], grad: [8, 9, 10] }
    ];
    const idx = pickBestSeam(prev, candidates);
    assert.equal(idx, 1);
    assert.equal(seamScore(prev, prev), 0);
  });
});

describe('ffmpeg.js', () => {
  const origEnv = { ...process.env };
  it('ffmpegBin uses FLOW_MCP_FFMPEG override and defaults to ffmpeg', async () => {
    process.env.FLOW_MCP_FFMPEG = '/custom/ffmpeg';
    assert.equal(ffmpegBin(), '/custom/ffmpeg');
    delete process.env.FLOW_MCP_FFMPEG;
    assert.equal(ffmpegBin(), 'ffmpeg');
  });
  it('ffprobeBin uses FLOW_MCP_FFPROBE override and defaults to ffprobe', async () => {
    process.env.FLOW_MCP_FFPROBE = '/custom/ffprobe';
    assert.equal(ffprobeBin(), '/custom/ffprobe');
    delete process.env.FLOW_MCP_FFPROBE;
    assert.equal(ffprobeBin(), 'ffprobe');
  });
  it('restores environment after test', () => {
    process.env = { ...origEnv };
  });
});

describe('account.js', () => {
  it('accountMismatch returns false for undefined expected', () => {
    assert.equal(accountMismatch('foo', undefined), false);
  });
  it('accountMismatch returns false for case-insensitive match', () => {
    assert.equal(accountMismatch('Foo', 'foo'), false);
    assert.equal(accountMismatch('foo', 'FOO'), false);
  });
  it('accountMismatch returns true for mismatch', () => {
    assert.equal(accountMismatch('foo', 'bar'), true);
  });
  it('accountMismatch returns true for undefined/empty visible', () => {
    assert.equal(accountMismatch(undefined, 'foo'), true);
    assert.equal(accountMismatch('', 'foo'), true);
  });
  it('accountError returns FlowError with correct properties', () => {
    const err = accountError();
    assert.equal(typeof err, 'object');
    assert.equal(err.code, 'ACCOUNT_MISMATCH');
    assert.equal(err.details.charged, 'no');
    assert.equal(err.details.next_action, 'reauth');
    assert.ok(typeof err.message === 'string');
    assert.ok(!/example\.com/.test(err.message));
  });
});

describe('flow/grid.js', () => {
  it('walkGrid yields 1 item with title "Tile A" and stops promptly', async () => {
    let called = false;
    const fakeTile = {
      getAttribute: async () => 'Tile A',
      locator: () => ({
        first: () => ({
          textContent: async () => 'Tile A'
        }),
        count: async () => 0
      }),
      evaluate: async () => 'id-1'
    };
    const fakePage = {
      locator: (_sel) => ({
        all: async () => [fakeTile]
      }),
      evaluate: async (_fn) => false
    };
    const items = [];
    for await (const item of walkGrid(fakePage, { settleMs: 0 })) {
      items.push(item);
    }
    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Tile A');
  });
});

describe('promo.js', () => {
  it('closePromoDialogs returns true and clicks only "Close"', async () => {
    const clicked = [];
    const fakeDialog = {
      isVisible: async () => true,
      getByRole: (_role, opts) => {
        assert.ok(opts.name.test('Close'));
        assert.ok(!opts.name.test('Claim bonus') && !opts.name.test('Accept') && !opts.name.test('Redeem'));
        return {
          first: () => ({
            isVisible: async () => true,
            click: async () => { clicked.push('Close'); }
          })
        };
      },
      locator: () => ({
        first: () => ({
          isVisible: async () => false,
          click: async () => {}
        })
      })
    };
    const fakePage = {
      locator: () => ({
        count: async () => 1,
        nth: () => fakeDialog
      })
    };
    const result = await closePromoDialogs(fakePage);
    assert.equal(result, true);
    assert.deepEqual(clicked, ['Close']);
  });
});

describe('src/server.ts', () => {
  it('contains Object.hasOwn(shapes, method)', () => {
    const src = readFileSync(join(process.cwd(), 'src/server.ts'), 'utf8');
    assert.ok(/Object\.hasOwn\(shapes,\s*method\)/.test(src));
  });
});