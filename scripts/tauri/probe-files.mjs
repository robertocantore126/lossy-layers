/**
 * What the desktop file endpoint does with what the page can send it.
 *
 * It never opens a picker: that needs a person. What it checks is the gate —
 * an id the pickers did not hand out, and a request without the token.
 */
import { connect } from './cdp.mjs';

const p = await connect();
const out = await p.evaluate(`(async () => {
  const s = await __TAURI_INTERNALS__.invoke('file_status');
  const call = async (path, token) => {
    const r = await fetch(s.url + path + '?id=f1&token=' + token, { method: 'POST' });
    return r.status + ' ' + (await r.text());
  };
  return {
    url: s.url,
    tokenLength: s.token.length,
    unknownRead: await call('/file/read', s.token),
    unknownWrite: await call('/file/begin', s.token),
    wrongToken: await call('/file/read', 'nope'),
  };
})()`);
console.log(JSON.stringify(out, null, 1));
p.close();
