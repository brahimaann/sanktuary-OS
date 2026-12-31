// Multi-user test for private boards, private channels, arrows and activity visibility.
// Runs the real server against temp data and a fake Clerk with three users.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = process.argv[2] || fileURLToPath(new URL('../server/index.mjs', import.meta.url));
const SECRET = 'sk_test_fake_secret_for_tests';
const USERS = ['alice', 'bob', 'carol'];

// ── Fake Clerk ──
const clerk = http
  .createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const m = req.url.match(/^\/users\/user_(\w+)/);
    if (m) return res.end(JSON.stringify({ id: `user_${m[1]}`, username: m[1] }));
    if (req.url.startsWith('/users'))
      return res.end(JSON.stringify(USERS.map((u) => ({ id: `user_${u}`, username: u, email_addresses: [], password_enabled: true }))));
    res.statusCode = 404;
    res.end('{}');
  })
  .listen(3197);

// ── Server on temp data ──
const dir = mkdtempSync(join(tmpdir(), 'sk-priv-'));
mkdirSync(join(dir, 'data'));
writeFileSync(
  join(dir, 'data', 'config.json'),
  JSON.stringify({ admins: ['alice'], drives: {}, spaces: [], members: {}, backup: { drive: null, hour: 3 } }),
);
writeFileSync(join(dir, 'data', 'status.json'), JSON.stringify({ drives: [] }));
const srv = spawn(process.execPath, [SERVER], {
  env: {
    ...process.env,
    PORT: '3196',
    DATA_DIR: join(dir, 'data'),
    THUMB_CACHE: join(dir, 'cache'), // never touch the real preview cache
    CLERK_SECRET_KEY: SECRET,
    CLERK_API_URL: 'http://127.0.0.1:3197',
    SITE_ORIGINS: '',
  },
});
let srvOut = '';
srv.stdout.on('data', (d) => (srvOut += d));
srv.stderr.on('data', (d) => (srvOut += d));
await new Promise((r) => srv.stdout.on('data', (d) => String(d).includes('sanktuary-os on') && r())); // wait until it's listening

const B = 'http://127.0.0.1:3196';
const cookie = (u) => {
  const p = Buffer.from(JSON.stringify({ sub: `user_${u}`, exp: Date.now() + 600000 })).toString('base64url');
  return `sk_session=${p}.${createHmac('sha256', SECRET).update(p).digest('base64url')}`;
};
const call = async (u, path, method = 'GET', body) => {
  const r = await fetch(B + path, {
    method,
    headers: { cookie: cookie(u), 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await r.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: r.status, data };
};
/** Opens an SSE stream and collects its text until closed. */
const stream = (u, path) => {
  const ctrl = new AbortController();
  const s = { text: '', ended: false, close: () => ctrl.abort() };
  fetch(B + path, { headers: { cookie: cookie(u) }, signal: ctrl.signal })
    .then(async (r) => {
      s.status = r.status;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        s.text += Buffer.from(value).toString();
      }
      s.ended = true;
    })
    .catch(() => {
      s.ended = true;
    });
  return s;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
const failed = [];
const check = (name, ok, extra = '') => {
  ok ? pass++ : failed.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};

try {
  const songs = '/api/tracks/songs';
  const idea = { title: 'Midnight', status: 'Idea', credits: [{ name: 'bob', role: 'Writer' }], mentions: ['@carol'] };
  check('songs require sign-in', (await fetch(B + songs)).status === 401);
  const made = await call('bob', songs, 'POST', idea);
  check('new song', made.status === 200 && made.data.editable);
  const trackUrl = songs + '/' + made.data.id;
  const outsider = (await call('alice', songs)).data[0];
  check('uncredited member can view', outsider.title === idea.title && !outsider.editable);
  check('uncredited admin cannot self-credit', (await call('alice', trackUrl, 'PATCH', { ...idea, mentions: ['@alice'] })).status === 403);
  check('legacy track route cannot edit', (await call('alice', '/api/tracks/track/' + made.data.id, 'PATCH', idea)).status === 404);
  check('unknown status rejected', (await call('bob', trackUrl, 'PATCH', { ...idea, status: 'Done' })).status === 400);
  check('mentioned member edits', (await call('carol', trackUrl, 'PATCH', { ...idea, status: 'Mixing' })).status === 200);
  check('credited member revokes mention', (await call('bob', trackUrl, 'PATCH', { ...idea, mentions: ['@caroline'] })).status === 200);
  check('only exact mentions count', (await call('carol', trackUrl, 'PATCH', idea)).status === 403);

  {
    const assets = trackUrl + '/assets';
    const put = (name, extra = '') =>
      fetch(B + assets + '?name=' + name + '&size=4&upload=take1234' + extra, {
        method: 'PUT',
        headers: { cookie: cookie('alice') },
        body: 'test',
      });
    check('reject nonaudio bounce', (await put('words.txt', '&bounce')).status === 415);
    const first = (await (await put('one.wav', '&bounce')).json()).assets[0];
    const second = (await (await put('two.wav', '&bounce')).json()).assets;
    check('member uploads newest first', second[0].name === 'two.wav' && second[1].id === first.id);
    const take = assets + '?file=' + first.id;
    check('private audio', (await fetch(B + take)).status === 401);
    const note = { seconds: 42, text: 'Late' };
    check('member cannot annotate', (await call('alice', take, 'PATCH', note)).status === 403);
    const annotated = (await call('bob', take, 'PATCH', note)).data.assets;
    check('version notes isolated', !annotated[0].notes.length && annotated[1].notes[0].seconds === 42);
    check('member cannot remove', (await call('alice', take, 'DELETE')).status === 403);
    check('editor removes', (await call('bob', take, 'DELETE')).status === 200 && (await call('bob', take)).status === 404);
    const albums = songs + '/albums';
    const album = { title: 'Night', items: [made.data.id], cover: 'none' };
    check('albums require sign-in', (await fetch(B + albums)).status === 401);
    check('no unfinished songs', (await call('bob', albums, 'POST', album)).status === 400);
    const song2 = (await call('bob', songs, 'POST', { ...idea, title: 'Sunrise', status: 'Out' })).data;
    await call('bob', trackUrl, 'PATCH', { ...idea, status: 'Mastered' });
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const art = await fetch(B + assets + '?name=cover.png&size=' + image.length + '&upload=cover123', {
      method: 'PUT',
      headers: { cookie: cookie('bob') },
      body: image,
    });
    album.cover = (await art.json()).assets[0].id;
    album.items.unshift(song2.id);
    const saved = (await call('bob', albums, 'POST', album)).data[0];
    check('album cover and order', saved.cover === album.cover && saved.items.join() === album.items.join());
    check('creator only edits', (await call('carol', albums, 'POST', saved)).status === 403);
    check('duplicate refused', (await call('bob', albums, 'POST', { ...saved, items: [made.data.id, made.data.id] })).status === 400);
    saved.items.reverse();
    await call('bob', albums, 'POST', saved);
    check('order persists', (await call('carol', albums)).data[0].items[0] === made.data.id);
  }
  // ── Private boards ──
  const board = (await call('bob', '/api/boards', 'POST', { name: 'Bob Board' })).data;
  const carolLive = stream('carol', `/api/boards/${board.id}/live`);
  await wait(300);
  check('public board: carol can open it', carolLive.status === 200);
  check('non-owner, non-admin cannot restrict', (await call('carol', `/api/boards/${board.id}`, 'PATCH', { members: [] })).status === 403);
  check('owner restricts to alice', (await call('bob', `/api/boards/${board.id}`, 'PATCH', { members: ['alice'] })).status === 200);
  await wait(300);
  check('carol is disconnected when she loses access', carolLive.ended && carolLive.text.includes('event: deleted'));
  const list = async (u) => (await call(u, '/api/boards')).data.map((b) => b.id);
  check('bob (owner) still sees it', (await list('bob')).includes(board.id));
  check('alice (member + admin) sees it', (await list('alice')).includes(board.id));
  check('carol does not see it in the list', !(await list('carol')).includes(board.id));
  check('carol cannot open live', (await call('carol', `/api/boards/${board.id}/live`)).status === 404);
  check('carol cannot send edits', (await call('carol', `/api/boards/${board.id}/ops`, 'POST', { conn: 'x', ops: [] })).status === 404);
  check('carol cannot fetch its images', (await call('carol', `/api/boards/${board.id}/assets/x.png`)).status === 404);

  // ── Arrows on a canvas, rejected on a plan ──
  const bobLive = stream('bob', `/api/boards/${board.id}/live`);
  await wait(300);
  const conn = JSON.parse(
    bobLive.text
      .split('\n')
      .find((l) => l.startsWith('data:'))
      .slice(5),
  ).you.conn;
  await call('bob', `/api/boards/${board.id}/ops`, 'POST', {
    conn,
    ops: [
      { put: { id: 'a', type: 'note', x: 0, y: 0, w: 100, h: 100, z: 1 } },
      { put: { id: 'b', type: 'note', x: 300, y: 0, w: 100, h: 100, z: 2 } },
      { put: { id: 'e', type: 'edge', from: 'a', to: 'b', x: 0, y: 0, w: 0, h: 0, z: 0 } },
    ],
  });
  await wait(1300);
  const saved = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'data', 'boards', board.id, 'board.json'), 'utf8'));
  check(
    'arrow saved on the canvas',
    saved.items.some((i) => i.type === 'edge' && i.from === 'a' && i.to === 'b'),
  );
  bobLive.close();

  // ── Public board links: guests view (or comment) without an account, even on a private board ──
  const guest = async (path, method = 'GET', body, headers = {}) => {
    const r = await fetch(B + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body && JSON.stringify(body),
    });
    return { status: r.status, text: await r.text(), cookie: r.headers.get('set-cookie') };
  };
  check('carol cannot make a link to it', (await call('carol', `/api/boards/${board.id}/shares`, 'POST', { days: 7 })).status === 404);
  const view = (await call('bob', `/api/boards/${board.id}/shares`, 'POST', { days: 7, level: 'view' })).data;
  check('owner makes a view link', view.level === 'view' && /^\/b\/[\w-]{32}$/.test(view.url));
  check('the page loads', (await guest(view.url)).status === 200);
  check('a guest sees the name', JSON.parse((await guest(`${view.url}/info`)).text).name === 'Bob Board');
  const guestLive = (() => {
    const ctrl = new AbortController();
    const s = { text: '', ended: false, close: () => ctrl.abort() };
    fetch(`${B}${view.url}/live`, { signal: ctrl.signal })
      .then(async (r) => {
        for await (const v of r.body) s.text += Buffer.from(v).toString();
        s.ended = true;
      })
      .catch(() => (s.ended = true));
    return s;
  })();
  await wait(300);
  check('a guest gets the items live', guestLive.text.includes('"id":"a"') && !guestLive.text.includes('"members"'));
  check('a view link cannot comment', (await guest(`${view.url}/note`, 'POST', { name: 'Zed', text: 'hi' })).status === 403);
  check('a made-up link is a 404', (await guest(`/b/${'x'.repeat(32)}/info`)).status === 404);

  const talk = (await call('bob', `/api/boards/${board.id}/shares`, 'POST', { days: 0, level: 'comment', password: 'open sesame' })).data;
  check('a password link hides the board', JSON.parse((await guest(`${talk.url}/info`)).text).locked === true);
  check('...and its items', (await guest(`${talk.url}/live`)).status === 401);
  check('wrong password refused', (await guest(`${talk.url}/unlock`, 'POST', { password: 'nope' })).status === 403);
  const un = await guest(`${talk.url}/unlock`, 'POST', { password: 'open sesame' });
  const jar = { cookie: un.cookie.split(';')[0] };
  const note = await guest(`${talk.url}/note`, 'POST', { name: 'Zed', text: 'Love the blue one', x: 10, y: 20 }, jar);
  check('a comment link pins a signed note', note.status === 200 && JSON.parse(note.text).text.includes('Zed: Love the blue one'));
  await wait(300);
  check('other guests see it live', guestLive.text.includes('Love the blue one'));
  check('carol (no access) still cannot make links', (await call('carol', `/api/boards/${board.id}/shares`)).status === 404);
  check('owner lists the links', (await call('bob', `/api/boards/${board.id}/shares`)).data.length === 2);

  const ask = await guest('/api/public/join', 'POST', {
    name: 'Zed',
    email: 'zed@example.com',
    message: 'I am the client',
    board: view.url.slice(3),
  });
  check('a guest asks for access', ask.status === 200);
  const joins = (await call('alice', '/api/public/admin')).data.joins;
  check(
    'the request names the board',
    joins.some((j) => j.name === 'Zed' && j.boardName === 'Bob Board'),
  );

  check('owner turns the link off', (await call('bob', `/api/boards/${board.id}/shares/${view.token}`, 'DELETE')).data.revoked === true);
  await wait(300);
  check('guests on it are dropped', guestLive.ended);
  check('the link stops working', (await guest(`${view.url}/info`)).status === 410);

  check('the landing page and its tabs load', (await guest('/welcome')).status === 200 && (await guest('/welcome/mrnd')).status === 200);
  check('the prints page loads', (await guest('/prints')).status === 200 && (await guest('/printsx')).status === 404);
  check('an unknown landing tab is a 404', (await guest('/welcome/nope')).status === 404);

  // ── Private plan: activity only visible to its people ──
  const plan = (await call('bob', '/api/boards', 'POST', { name: 'Secret Plan', kind: 'kanban' })).data;
  await call('bob', `/api/boards/${plan.id}`, 'PATCH', { members: [] }); // bob only (+ admins)
  const planLive = stream('bob', `/api/boards/${plan.id}/live`);
  const carolFeed = stream('carol', '/api/live');
  await wait(400);
  const init = JSON.parse(
    planLive.text
      .split('\n')
      .find((l) => l.startsWith('data:'))
      .slice(5),
  );
  const done = init.items.find((i) => i.title === 'Done').id;
  await call('bob', `/api/boards/${plan.id}/ops`, 'POST', {
    conn: init.you.conn,
    ops: [{ put: { id: 'c1', type: 'card', col: done, order: 1, title: 'Top secret task' } }],
  });
  await wait(400);
  const feed = async (u) => (await call(u, '/api/activity')).data.map((a) => a.card).filter(Boolean);
  check('bob sees "finished" on his private plan', (await feed('bob')).includes('Top secret task'));
  check('alice (admin) sees it too', (await feed('alice')).includes('Top secret task'));
  check('carol does not see it in the feed', !(await feed('carol')).includes('Top secret task'));
  check('carol did not get it live', !carolFeed.text.includes('Top secret task'));
  await call('bob', `/api/boards/${plan.id}/ops`, 'POST', {
    conn: init.you.conn,
    ops: [{ put: { id: 'e2', type: 'edge', from: 'x', to: 'y', x: 0, y: 0, w: 0, h: 0 } }],
  });
  await wait(1300);
  const planSaved = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'data', 'boards', plan.id, 'board.json'), 'utf8'));
  check(
    'edge items rejected on a plan (not saved)',
    !planSaved.items.some((i) => i.id === 'e2') && planSaved.items.some((i) => i.id === 'c1'),
  );
  planLive.close();

  // ── Private channels ──
  const bobFeed = stream('bob', '/api/live');
  await wait(300);
  const ch = (await call('alice', '/api/chat', 'POST', { name: 'Secret Room', private: true, members: ['bob'] })).data;
  check(
    'private channel created with alice + bob',
    ch.private && ch.members.includes('alice') && ch.members.includes('bob'),
    JSON.stringify(ch.members),
  );
  const chans = async (u) => (await call(u, '/api/chat')).data.channels.map((c) => c.id);
  check('bob sees it', (await chans('bob')).includes(ch.id));
  check('carol does not see it', !(await chans('carol')).includes(ch.id));
  check('carol cannot read it', (await call('carol', `/api/chat/${ch.id}`)).status === 404);
  check('carol cannot post to it', (await call('carol', `/api/chat/${ch.id}`, 'POST', { text: 'hi' })).status === 404);
  await call('bob', `/api/chat/${ch.id}`, 'POST', { text: 'psst secret' });
  await wait(300);
  check('bob gets the message live', bobFeed.text.includes('psst secret'));
  check('carol does not get it live', !carolFeed.text.includes('psst secret'));
  check(
    'bob (not creator/admin) cannot change members',
    (await call('bob', `/api/chat/${ch.id}`, 'PATCH', { members: ['bob', 'carol'] })).status === 403,
  );
  check('alice adds carol', (await call('alice', `/api/chat/${ch.id}`, 'PATCH', { members: ['bob', 'carol'] })).status === 200);
  check(
    'now carol can read the history',
    (await call('carol', `/api/chat/${ch.id}`)).data.some?.((m) => m.text === 'psst secret'),
  );
  check('public #general still visible to carol', (await chans('carol')).includes('general'));
  bobFeed.close();
  carolFeed.close();

  // Moodboard of the month: a board started from the month template is sorted into mood lanes on /cities/moodboard,
  // visitors react, and turning its link off takes the month down
  const mood = (await call('bob', '/api/boards', 'POST', { name: 'October mood', template: 'month' })).data;
  const moodFile = join(dir, 'data', 'boards', mood.id, 'board.json');
  const moodSaved = JSON.parse(readFileSync(moodFile, 'utf8'));
  check('the template has the four mood lanes', moodSaved.items.map((i) => i.text).join() === 'HYPE,COOL,SAD,BEAUTIFUL');
  // The team drops a note under SAD and a team file (never public) under HYPE
  const sadNote = { id: 'note1', type: 'note', x: 2450, y: 200, w: 200, h: 120, z: 1, text: 'rainy bus stop' };
  const teamFile = { id: 'file1', type: 'file', x: 0, y: 200, w: 200, h: 120, z: 1, src: '/api/files/team/secret.png', name: 'secret.png' };
  writeFileSync(moodFile, JSON.stringify({ ...moodSaved, items: [...moodSaved.items, sadNote, teamFile] }));
  check(
    'a member cannot feature a board',
    (await call('bob', `/api/boards/${mood.id}/feature`, 'POST', { month: '2026-10' })).status === 403,
  );
  check('a bad month is refused', (await call('alice', `/api/boards/${mood.id}/feature`, 'POST', { month: '2026-13' })).status === 400);
  const feat = await call('alice', `/api/boards/${mood.id}/feature`, 'POST', { month: '2026-10', note: 'Fall in the Cities' });
  check('an admin features it', feat.status === 200 && feat.data.url === '/cities/moodboard/2026-10', JSON.stringify(feat.data));
  const months = (await (await fetch(`${B}/api/blog/moodboards`)).json()).months;
  check(
    'anyone sees the month',
    months[0]?.month === '2026-10' && months[0].name === 'October mood' && months[0].note === 'Fall in the Cities',
  );
  check('the month has its own page', /October 2026 Moodboard/.test(await (await fetch(`${B}/cities/moodboard/2026-10`)).text()));
  const wall = await (await fetch(`${B}/api/blog/moodboards/2026-10`)).json();
  check(
    'drops land in their lane, team files stay private',
    wall.drops?.length === 1 && wall.drops[0].id === 'note1' && wall.drops[0].mood === 'sad',
    JSON.stringify(wall.drops),
  );
  const react = (body) =>
    fetch(`${B}/api/blog/moodboards/2026-10`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  check('a visitor reacts', (await (await react({ item: 'note1', mood: 'sad' })).json()).sad === 1);
  check('an unknown mood is refused', (await react({ item: 'note1', mood: 'angry' })).status === 400);
  check('an unknown drop is refused', (await react({ item: 'nope', mood: 'sad' })).status === 404);
  const token = wall.board?.split('/')[2];
  await call('alice', `/api/boards/${mood.id}/shares/${token}`, 'DELETE');
  check('turning the link off takes the month down', !(await (await fetch(`${B}/api/blog/moodboards`)).json()).months.length);

  // ── Member portfolios: visitors see every live one, a signed-in member lands on their own ──
  await call('bob', '/api/profiles/me', 'PUT', {
    displayName: 'Bobby',
    portfolio: {
      live: true,
      headline: 'Beats',
      theme: 'night',
      accent: 'red',
      blocks: [
        { id: 'pic1', type: 'photo', size: 'tall', title: 'Shoot' },
        { id: 'lnk1', type: 'link', size: 'huge', title: 'Clip', url: 'javascript:alert(1)' },
        { type: 'nope', text: 'Hi' },
      ],
    },
  });
  await call('carol', '/api/profiles/me', 'PUT', { portfolio: { live: false, headline: 'Secret' } });
  // a photo block's picture: uploaded by its owner, public once the portfolio is live, gone when the block is
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const up = await fetch(`${B}/api/profiles/me/portfolio/pic1`, { method: 'PUT', headers: { cookie: cookie('bob') }, body: png });
  check('a member uploads a photo block picture', up.status === 200);
  check('anyone sees it on a live portfolio', (await fetch(`${B}/api/public/portfolios/bob/img/pic1`)).status === 200);
  check('a picture of no block is not served', (await fetch(`${B}/api/public/portfolios/bob/img/nope99`)).status === 404);
  const index = await (await fetch(`${B}/api/public/portfolios`)).json();
  check('the index lists live portfolios only', index.people.map((p) => p.username).join() === 'bob', JSON.stringify(index));
  const bobPf = await (await fetch(`${B}/api/public/portfolios/bob`)).json();
  check(
    'a live portfolio is public, cleaned on save',
    bobPf.displayName === 'Bobby' &&
      bobPf.theme === 'night' &&
      bobPf.accent === '' &&
      bobPf.blocks.map((b) => `${b.type}:${b.size}`).join() === 'photo:tall,link:normal,text:normal' &&
      bobPf.blocks[1].url === '' &&
      !bobPf.mine,
    JSON.stringify(bobPf),
  );
  check('the picture shows as present', bobPf.blocks[0].img === true);
  await call('bob', '/api/profiles/me', 'PUT', { portfolio: { ...bobPf, blocks: bobPf.blocks.slice(1) } });
  check('removing the block removes its picture', (await fetch(`${B}/api/public/portfolios/bob/img/pic1`)).status === 404);
  check('and the file', !existsSync(join(dir, 'data', 'profiles', 'portfolio', 'bob', 'pic1.webp')));
  check("a portfolio that isn't live is hidden from visitors", (await fetch(`${B}/api/public/portfolios/carol`)).status === 404);
  const carolPf = await call('carol', '/api/public/portfolios/carol');
  check(
    'its owner gets a preview',
    carolPf.status === 200 && carolPf.data.mine && !carolPf.data.live && carolPf.data.headline === 'Secret',
  );
  check('others still get a 404', (await call('alice', '/api/public/portfolios/carol')).status === 404);
  const visit = await fetch(`${B}/portfolios`, { redirect: 'manual' });
  check('a visitor gets the index of every portfolio', visit.status === 200 && /Portfolios/.test(await visit.text()));
  const signedIn = await fetch(`${B}/portfolios`, { redirect: 'manual', headers: { cookie: cookie('carol') } });
  check('a signed-in member lands on their own', signedIn.status === 302 && signedIn.headers.get('location') === '/portfolios/carol');
  const all = await fetch(`${B}/portfolios?all`, { redirect: 'manual', headers: { cookie: cookie('carol') } });
  check('?all shows a member the index', all.status === 200);
  check('the studio portfolio stays at /portfolio', /Portfolio · Sanktuary/.test(await (await fetch(`${B}/portfolio`)).text()));

  // ── Library: anyone adds and co-signs; only whoever added it or an admin edits or removes ──
  const book = (await call('bob', '/api/library', 'POST', { kind: 'Book', title: 'The Souls of Black Folk', blurb: 'Read it.' })).data;
  check('a member adds a book', book.id && book.addedBy === 'bob');
  check(
    'a classic needs an https link',
    (await call('bob', '/api/library', 'POST', { kind: 'Classic', title: 'x', link: 'ftp://x' })).status === 400,
  );
  check('carol co-signs it', (await call('carol', `/api/library/${book.id}`, 'PATCH', { cosign: true })).data.cosigns?.includes('carol'));
  check('carol cannot edit it', (await call('carol', `/api/library/${book.id}`, 'PATCH', { blurb: 'mine now' })).status === 403);
  check('carol cannot remove it', (await call('carol', `/api/library/${book.id}`, 'DELETE')).status === 403);
  await call('bob', '/api/library', 'POST', { kind: 'Archive', title: 'Scrapped tape' });
  const shelf = await (await fetch(`${B}/api/public/library`)).json();
  check(
    'visitors see books on the CITIES Library',
    shelf.items.some((i) => i.title === 'The Souls of Black Folk'),
  );
  check('the team archive stays inside', !shelf.items.some((i) => i.title === 'Scrapped tape'));
  const song = (await call('bob', '/api/library', 'POST', { kind: 'Classic', title: 'Yellow Diamonds' })).data;
  const putTrack = (u, id, name, body) =>
    fetch(`${B}/api/library/${id}/audio?name=${encodeURIComponent(name)}`, { method: 'PUT', headers: { cookie: cookie(u) }, body });
  check('only audio files go on the radio', (await putTrack('bob', song.id, 'x.exe', 'MZ')).status === 400);
  check('carol cannot swap bob’s track', (await putTrack('carol', song.id, 'x.mp3', 'ID3')).status === 403);
  check('bob uploads his track', (await putTrack('bob', song.id, 'Yellow Diamonds.mp3', 'ID3fake')).status === 200);
  const pub = (await (await fetch(`${B}/api/public/library`)).json()).items.find((i) => i.title === 'Yellow Diamonds');
  const played = await fetch(B + pub.audio, { headers: { range: 'bytes=0-2' } });
  check('a track with no station plays on Renaissance', pub.station === 'Renaissance');
  check('visitors can play it', played.status === 206 && (await played.text()) === 'ID3');
  check('an admin can remove it', (await call('alice', `/api/library/${book.id}`, 'DELETE')).status === 200);
  check('removed entries leave the list', !(await call('carol', '/api/library')).data.items.some((i) => i.id === book.id));
  // Notes are kept per account: they follow you to another device, and nobody else sees them
  const put = (u, path, content) => call(u, '/api/notes', 'PUT', { path, content });
  check('a note saves to your account', (await put('bob', 'C:/Desktop/idea.txt', 'hook in the bridge')).status === 200);
  check(
    'your note comes back on any device',
    (await call('bob', '/api/notes')).data.notes?.['C:/Desktop/idea.txt']?.content === 'hook in the bridge',
  );
  check("others don't see your notes", !(await call('alice', '/api/notes')).data.notes?.['C:/Desktop/idea.txt']);
  check('a note path must be on C:', (await put('bob', '../../config.json', 'x')).status === 400);
  check('a note path cannot climb out', (await put('bob', 'C:/../x.txt', 'x')).status === 400);
  await Promise.all([put('bob', 'C:/Desktop/a.txt', '1'), put('bob', 'C:/Desktop/b.txt', '2')]);
  const both = (await call('bob', '/api/notes')).data.notes;
  check('two quick saves both stick', both['C:/Desktop/a.txt'] && both['C:/Desktop/b.txt']);
  await call('bob', `/api/notes?path=${encodeURIComponent('C:/Desktop/a.txt')}`, 'DELETE');
  check('a deleted note is gone', !(await call('bob', '/api/notes')).data.notes['C:/Desktop/a.txt']);

  // Desktop and app settings are kept per account too, so they follow you to another device
  const state = (u, body) => call(u, '/api/state', 'PUT', body);
  check('settings save to your account', (await state('bob', { set: { 'sk:theme': 'white', sk_win_notepad: '{"x":1}' } })).status === 200);
  check('your settings come back on any device', (await call('bob', '/api/state')).data.state?.['sk:theme'] === 'white');
  check("others don't get your settings", !(await call('alice', '/api/state')).data.state?.['sk:theme']);
  check('only Sanktuary settings are kept', (await state('bob', { set: { __proto__x: '1' } })).status === 400);
  await state('bob', { del: ['sk_win_notepad'] });
  check('a removed setting is gone', !('sk_win_notepad' in (await call('bob', '/api/state')).data.state));

  // Clear in the notification tray empties your own log, not anyone else's
  for (const u of ['bob', 'carol']) {
    mkdirSync(join(dir, 'data', 'notifications'), { recursive: true });
    writeFileSync(
      join(dir, 'data', 'notifications', `${u}.jsonl`),
      JSON.stringify({ id: u, at: new Date().toISOString(), text: 'hi' }) + '\n',
    );
  }
  check('clear notifications works', (await call('bob', '/api/projects?notifications', 'DELETE')).status === 200);
  check('cleared notifications stay gone', (await call('bob', '/api/projects?notifications')).data.length === 0);
  check("clearing leaves others' notifications", (await call('carol', '/api/projects?notifications')).data.length === 1);

  // A store that can't be read (locked, or here a folder in its place) is an error, never an empty list that the
  // next save would write over the real file
  mkdirSync(join(dir, 'data', 'outreach.json'));
  check('an unreadable store is an error, not empty', (await call('alice', '/api/outreach')).status === 500);
  rmSync(join(dir, 'data', 'outreach.json'), { recursive: true });
  check('a missing store starts empty', (await call('alice', '/api/outreach')).status === 200);
} finally {
  srv.kill();
  clerk.close();
  const errors = srvOut.split('\n').filter((l) => l && !l.includes('sanktuary-os on'));
  console.log(
    `\n${pass} passed, ${failed.length} failed${failed.length ? ': ' + failed.join('; ') : ''}${errors.length ? '\nserver log:\n' + errors.join('\n') : ''}`,
  );
  if (failed.length) process.exitCode = 1; // a failed check fails npm test, so auto-deploy keeps the current site
  rmSync(dir, { recursive: true, force: true });
}
