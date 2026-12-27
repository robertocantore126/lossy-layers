"""Decode a PaintTool SAI 1.x .sai file: virtual FS, canvas, layer table, layers -> PNG."""
import struct, sys, os
import numpy as np
from PIL import Image

KEY = [0x9913D29E, 0x83F58D3D, 0xD0BE1526, 0x86442EB7, 0x7EC69BFB, 0x89D75F64, 0xFB51B239,
 0xFF097C56, 0xA206EF1E, 0x973D668D, 0xC383770D, 0x1CB4CCEB, 0x36F7108B, 0x40336BCD,
 0x84D123BD, 0xAFEF5DF3, 0x90326747, 0xCBFFA8DD, 0x25B94703, 0xD7C5A4BA, 0xE40A17A0,
 0xEADAE6F2, 0x6B738250, 0x76ECF24A, 0x6F2746CC, 0x9BF95E24, 0x1ECA68C5, 0xE71C5929,
 0x7817E56C, 0x2F99C471, 0x395A32B9, 0x61438343, 0x5E3E4F88, 0x80A9332C, 0x1879C69F,
 0x7A03D354, 0x12E89720, 0xF980448E, 0x03643576, 0x963C1D7B, 0xBBED01D6, 0xC512A6B1,
 0x51CB492B, 0x44BADEC9, 0xB2D54BC1, 0x4E7C2893, 0x1531C9A3, 0x43A32CA5, 0x55B25A87,
 0x70D9FA79, 0xEF5B4AE3, 0x8AE7F495, 0x923A8505, 0x1D92650C, 0xC94A9A5C, 0x27D4BB14,
 0x1372A9F7, 0x0C19A7FE, 0x64FA1A53, 0xF1A2EB6D, 0x9FEB910F, 0x4CE10C4E, 0x20825601,
 0x7DFC98C4, 0xA046C808, 0x8E90E7BE, 0x601DE357, 0xF360F37C, 0x00CD6F77, 0xCC6AB9D4,
 0x24CC4E78, 0xAB1E0BFC, 0x6A8BC585, 0xFD70ABF0, 0xD4A75261, 0x1ABF5834, 0x45DCFE17,
 0x5F67E136, 0x948FD915, 0x65AD9EF5, 0x81AB20E9, 0xD36EAF42, 0x0F7F45C7, 0x1BAE72D9,
 0xBE116AC6, 0xDF58B4D5, 0x3F0B960E, 0xC2613F98, 0xB065F8B0, 0x6259F975, 0xC49AEE84,
 0x29718963, 0x0B6D991D, 0x09CF7A37, 0x692A6DF8, 0x67B68B02, 0x2E10DBC2, 0x6C34E93C,
 0xA84B50A1, 0xAC6FC0BB, 0x5CA6184C, 0x34E46183, 0x42B379A9, 0x79883AB6, 0x08750921,
 0x35AF2B19, 0xF7AA886A, 0x49F281D3, 0xA1768059, 0x14568CFD, 0x8B3625F6, 0x3E1B2D9D,
 0xF60E14CE, 0x1157270A, 0xDB5C7EB3, 0x738A0AFA, 0x19C248E5, 0x590CBD62, 0x7B37C312,
 0xFC00B148, 0xD808CF07, 0xD6BD1C82, 0xBD50F1D8, 0x91DEA3B8, 0xFA86B340, 0xF5DF2A80,
 0x9A7BEA6E, 0x1720B8F1, 0xED94A56B, 0xBF02BE28, 0x0D419FA8, 0x073B4DBC, 0x829E3144,
 0x029F43E1, 0x71E6D51F, 0xA9381F09, 0x583075E0, 0xE398D789, 0xF0E31106, 0x75073EB5,
 0x5704863E, 0x6EF1043B, 0xBC407F33, 0x8DBCFB25, 0x886C8F22, 0x5AF4DD7A, 0x2CEACA35,
 0x8FC969DC, 0x9DB8D6B4, 0xC65EDC2F, 0xE60F9316, 0x0A84519A, 0x3A294011, 0xDCF3063F,
 0x41621623, 0x228CB75B, 0x28E9D166, 0xAE631B7F, 0x06D8C267, 0xDA693C94, 0x54A5E860,
 0x7C2170F4, 0xF2E294CB, 0x5B77A0F9, 0xB91522A6, 0xEC549500, 0x10DD78A7, 0x3823E458,
 0x77D3635A, 0x018E3069, 0xE039D055, 0xD5C341BF, 0x9C2400EA, 0x85C0A1D1, 0x66059C86,
 0x0416FF1A, 0xE27E05C8, 0xB19C4C2D, 0xFE4DF58F, 0xD2F0CE2A, 0x32E013C0, 0xEED637D7,
 0xE9FEC1E8, 0xA4890DCA, 0xF4180313, 0x7291738C, 0xE1B053A2, 0x9801267E, 0x2DA15BDB,
 0xADC4DA4F, 0xCF95D474, 0xC0265781, 0x1F226CED, 0xA7472952, 0x3C5F0273, 0xC152BA68,
 0xDD66F09B, 0x93C7EDCF, 0x4F147404, 0x3193425D, 0x26B5768A, 0x0E683B2E, 0x952FDF30,
 0x2A6BAE46, 0xA3559270, 0xB781D897, 0xEB4ECB51, 0xDE49394D, 0x483F629C, 0x2153845E,
 0xB40D64E2, 0x47DB0ED0, 0x302D8E4B, 0x4BF8125F, 0x2BD2B0AC, 0x3DC836EC, 0xC7871965,
 0xB64C5CDE, 0x9EA8BC27, 0xD1853490, 0x3B42EC6F, 0x63A4FD91, 0xAA289D18, 0x4D2B1E49,
 0xB8A060AD, 0xB5F6C799, 0x6D1F7D1C, 0xBA8DAAE6, 0xE51A0FC3, 0xD94890E7, 0x167DF6D2,
 0x879BCD41, 0x5096AC1B, 0x05ACB5DA, 0x375D24EE, 0x7F2EB6AA, 0xA535F738, 0xCAD0AD10,
 0xF8456E3A, 0x23FD5492, 0xB3745532, 0x53C1A272, 0x469DFCDF, 0xE897BF7D, 0xA6BBE2AE,
 0x68CE38AF, 0x5D783D0B, 0x524F21E4, 0x4A257B31, 0xCE7A07B2, 0x562CE045, 0x33B708A4,
 0x8CEE8AEF, 0xC8FB71FF, 0x74E52FAB, 0xCDB18796]
assert len(KEY) == 256
M = 0xFFFFFFFF
PAGE = 4096
SPAN = 512

def ks(p):
    return (KEY[(p >> 24) & 255] + KEY[(p >> 16) & 255] + KEY[(p >> 8) & 255] + KEY[p & 255]) & M

class Sai:
    def __init__(self, path):
        self.raw = open(path, 'rb').read()
        assert len(self.raw) % PAGE == 0
        self.tables = {}
    def words(self, i):
        return list(struct.unpack('<1024I', self.raw[i * PAGE:(i + 1) * PAGE]))
    def table(self, i):
        t = i - i % SPAN
        if t not in self.tables:
            w = self.words(t); prev = t & ~0x1FF; out = []
            for c in w:
                x = (prev ^ c ^ ks(prev)) & M
                out.append(((x << 16) | (x >> 16)) & M); prev = c
            self.tables[t] = out
        return self.tables[t]
    def page(self, i):
        tab = self.table(i)
        chk = tab[(i % SPAN) * 2]; nxt = tab[(i % SPAN) * 2 + 1]
        w = self.words(i); prev = chk; out = []
        for c in w:
            out.append((c - (prev ^ ks(prev))) & M); prev = c
        s = 0
        for v in out:
            s = (((s << 1) | (s >> 31)) & M) ^ v
        ok = (s | 1) == chk
        return struct.pack('<1024I', *out), nxt, ok
    def fat(self, i):
        ents = []
        while True:
            data, nxt, ok = self.page(i)
            for k in range(64):
                e = data[k * 64:(k + 1) * 64]
                flags, = struct.unpack_from('<I', e, 0)
                if flags == 0: break
                name = e[4:36].split(b'\0')[0].decode('latin1')
                typ = e[38]; pidx, size = struct.unpack_from('<II', e, 40)
                ents.append((name, typ, pidx, size))
            if not nxt: break
            i = nxt
        return ents
    def read(self, pidx, size):
        out = b''; i = pidx
        while len(out) < size:
            data, nxt, ok = self.page(i)
            out += data; i = nxt
            if not i and len(out) < size: break
        return out[:size]
    def walk(self, i=2, pre=''):
        res = {}
        for name, typ, pidx, size in self.fat(i):
            p = pre + '/' + name
            if typ == 0x10: res.update(self.walk(pidx, p))
            else: res[p] = (pidx, size)
        return res

def packbits(src, dst, ch):
    i = 0; d = ch; n = len(src)
    while i < n:
        L = src[i]; i += 1
        if L == 128: continue
        if L < 128:
            L += 1
            dst[d:d + 4 * L:4] = np.frombuffer(src[i:i + L], np.uint8); i += L; d += 4 * L
        else:
            L = 257 - L; v = src[i]; i += 1
            dst[d:d + 4 * L:4] = v; d += 4 * L

def parse_layer(buf):
    typ, lid, bx, by, bw, bh, unk, op, vis, pres, clip, unk4, blend = struct.unpack_from('<IIiiIIIBBBBBI', buf, 0)
    o = struct.calcsize('<IIiiIIIBBBBBI')
    tags = {}
    while True:
        tag, = struct.unpack_from('<I', buf, o); o += 4
        if tag == 0: break
        sz, = struct.unpack_from('<I', buf, o); o += 4
        tags[struct.pack('>I', tag).decode('latin1')] = buf[o:o + sz]; o += sz
    info = dict(type=typ, id=lid, x=bx, y=by, w=bw, h=bh, opacity=op, visible=vis, preserve=pres,
                clip=clip, blend=struct.pack('>I', blend).decode('latin1'), unk=unk, unk4=unk4)
    return info, tags, o

def decode_raster(info, buf, o):
    tx, ty = info['w'] // 32, info['h'] // 32
    tmap = buf[o:o + tx * ty]; o += tx * ty
    img = np.zeros((info['h'], info['w'], 4), np.uint8)
    tile = np.zeros(4096, np.uint8)
    for y in range(ty):
        for x in range(tx):
            if not tmap[y * tx + x]: continue
            tile[:] = 0
            for ch in range(4):
                sz, = struct.unpack_from('<H', buf, o); o += 2
                packbits(buf[o:o + sz], tile, ch); o += sz
            extra = []
            for ch in range(4):
                sz, = struct.unpack_from('<H', buf, o); o += 2; extra.append(sz); o += sz
            img[y * 32:(y + 1) * 32, x * 32:(x + 1) * 32] = tile.reshape(32, 32, 4)
    return img, o

if __name__ == '__main__':
    s = Sai(sys.argv[1]); outdir = sys.argv[2]; os.makedirs(outdir, exist_ok=True)
    files = s.walk()
    for p, (i, n) in sorted(files.items()): print(f'{p:40s} page={i:6d} size={n}')
    canvas = s.read(*files['/canvas'])
    print('canvas head', struct.unpack_from('<III', canvas, 0), 'len', len(canvas))
    o = 12
    while o + 8 <= len(canvas):
        tag, = struct.unpack_from('<I', canvas, o)
        if tag == 0: break
        sz, = struct.unpack_from('<I', canvas, o + 4)
        print('  canvas tag', struct.pack('>I', tag), sz, canvas[o + 8:o + 8 + min(sz, 64)].hex()); o += 8 + sz
    for p in files:
        if p.startswith('/layers/') or p.startswith('/sublayers/'):
            buf = s.read(*files[p]); info, tags, o = parse_layer(buf)
            name = tags.get('name', b'').split(b'\0')[0].decode('cp1251', 'replace')
            print(p, name, info, {k: (v.hex() if len(v) < 40 else len(v)) for k, v in tags.items() if k != 'name'})
            if info['type'] in (3, 6):
                try:
                    img, end = decode_raster(info, buf, o)
                    print('   raster decoded, consumed', end, 'of', len(buf))
                    bgra = img.astype(np.float32); a = bgra[..., 3:4]
                    rgb = np.where(a > 0, bgra[..., 2::-1] * 255 / np.maximum(a, 1), 0).clip(0, 255)
                    Image.fromarray(np.concatenate([rgb, a], 2).astype(np.uint8), 'RGBA').save(
                        os.path.join(outdir, p.strip('/').replace('/', '_') + '.png'))
                    np.save(os.path.join(outdir, p.strip('/').replace('/', '_') + '.npy'), img)
                except Exception as e:
                    print('   raster failed', e)
    if '/thumbnail' in files:
        t = s.read(*files['/thumbnail']); w, h, mg = struct.unpack_from('<III', t, 0)
        px = np.frombuffer(t[12:12 + w * h * 4], np.uint8).reshape(h, w, 4)
        Image.fromarray(px[..., [2, 1, 0, 3]].copy(), 'RGBA').save(os.path.join(outdir, 'thumbnail.png'))
