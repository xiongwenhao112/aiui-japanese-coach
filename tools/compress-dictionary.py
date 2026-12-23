"""Lossless whole-dictionary export; retains every application dictionary field."""
import json, hashlib, sys, zlib
from pathlib import Path

source, output = map(Path, sys.argv[1:])
info = json.loads((source / 'info.json').read_text())
info.update(format=3, encoding='range-lines-json', buckets=64, ranges={}, files={})
output.mkdir(parents=True, exist_ok=True)
for group in ['index', 'entries']:
    rows = json.loads((source / f'{group}.json').read_text())
    size = (len(rows) + 63) // 64
    info['ranges'][group] = []
    for n, offset in enumerate(range(0, len(rows), size)):
        block = rows[offset:offset + size]
        if group == 'index':
            assert all('\n' not in row[0] and '\t' not in row[0] and '\r' not in row[0] for row in block)
            raw = ''.join(row[0] + '\t' + json.dumps(row[1], separators=(',', ':')) + '\n' for row in block).encode()
        else:
            data = {str(row[0]): dict(k=row[1], r=row[2], s=row[3]) for row in block}
            raw = json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode()
        name = f'{group}-{n:03}.js'
        # AIX compresses these sorted strings natively. Keep JSON decoding native
        # too: a JS LZMA decoder took seconds per block in the actual Ink VM.
        content = ('export default ' + json.dumps(raw.decode(), ensure_ascii=False) + ';\n').encode()
        (output / name).write_bytes(content)
        info['ranges'][group].append(block[0][0])
        info['files'][name] = dict(bytes=len(content), compressedBytes=len(zlib.compress(content)), rawBytes=len(raw), rows=len(block), sha256=hashlib.sha256(raw).hexdigest())
info['sourceUncompressedBytes'] = info.get('uncompressedBytes')
info['uncompressedBytes'] = sum(v['bytes'] for v in info['files'].values())
(output / 'manifest.json').write_text(json.dumps(info, ensure_ascii=False, indent=2) + '\n')
print(json.dumps(dict(entries=info['entries'], compressedBytes=sum(v['compressedBytes'] for v in info['files'].values()), blocks=len(info['files']))))
