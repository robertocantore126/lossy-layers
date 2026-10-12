"""Rebuild the source inventory, without running or changing PhotoCraft.

Literal command IDs are discovery evidence, not runtime feature certification.
"""
import argparse
import csv
import hashlib
import json
import re
import subprocess
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--photocraft', type=Path, required=True)
args = parser.parse_args()
pc = args.photocraft.resolve()
repo = Path(__file__).resolve().parents[1]
out = repo / 'docs' / 'porting-evidence'
out.mkdir(parents=True, exist_ok=True)

def git(root, *args):
    return subprocess.check_output(['git', '-C', str(root), *args], text=True).strip()

sources = []
commands = []
ll_ids = set()
for product, root, folders in [('Lossy Layers', repo, ['src']), ('PhotoCraft', pc, ['crates/engine/src', 'crates/ui-egui/src', 'crates/doc/src', 'crates/paint/src'])]:
    for folder in folders:
        for path in sorted((root / folder).rglob('*')):
            if path.suffix not in ['.rs', '.ts'] or 'tests' in path.parts or path.stem.endswith('_tests'):
                continue
            raw = path.read_bytes()
            text = raw.decode('utf-8-sig')
            relative = path.relative_to(root).as_posix()
            sources.append({'product': product, 'path': relative, 'sha256': hashlib.sha256(raw).hexdigest()})
            production = text.split('#[cfg(test)]')[0]
            pattern = r'''(?:\bid\s*:\s*|\b(?:cmd|spec)!\s*\(\s*)['"]([A-Za-z][A-Za-z0-9_.-]*)['"]'''
            for match in re.finditer(pattern, production):
                ident = match[1]
                if product == 'Lossy Layers':
                    if folder == 'src' and relative.startswith('src/commands/'):
                        ll_ids.add(ident)
                elif relative.startswith('crates/engine/src/'):
                    commands.append({'id': ident, 'source': relative, 'line': production[:match.start()].count('\n') + 1})

state = (pc / 'crates/ui-egui/src/state.rs').read_text(encoding='utf-8')
tool_block = re.search(r'pub const ALL: \[Tool; (\d+)\] = \[(.*?)\];', state, re.S)
tools = re.findall(r'Tool::(\w+)', tool_block[2])
assert len(tools) == int(tool_block[1])
manifest = {
    'date': '2026-10-12',
    'photocraft': {'root': str(pc), 'head': git(pc, 'rev-parse', 'HEAD'), 'status': git(pc, 'status', '--short')},
    'lossyLayers': {'baseHead': git(repo, 'rev-parse', 'HEAD'), 'branch': git(repo, 'branch', '--show-current')},
    'limitations': ['Static literal ID scan; generated command IDs are omitted.', 'An ID is not proof of registration, enablement, UI quality or runtime correctness.', 'Hashes include existing uncommitted source changes.'],
    'tools': tools,
    'sources': sources,
}
(out / 'source-manifest.json').write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
unique = {(row['id'], row['source'], row['line']): row for row in commands}
with (out / 'photocraft-command-candidates.csv').open('w', newline='', encoding='utf-8-sig') as f:
    writer = csv.DictWriter(f, fieldnames=['id', 'source', 'line', 'lossyExactId', 'evidence'])
    writer.writeheader()
    for row in sorted(unique.values(), key=lambda r: (r['id'], r['source'], r['line'])):
        writer.writerow({**row, 'lossyExactId': row['id'] in ll_ids, 'evidence': 'SOURCE_LITERAL_ONLY; semantic mapping required'})
menu_source = (pc / 'crates/ui-egui/src/menu_catalog.rs').read_text(encoding='utf-8')
menu_rows = []
for number, line in enumerate(menu_source.splitlines(), 1):
    match = re.search(r'\(&\[(.*?)\], "(.*?)", (.*), "([A-Za-z][A-Za-z0-9_.-]*)"\)', line)
    if match:
        menu_rows.append({'id': match[4], 'menu': ' > '.join(re.findall(r'"(.*?)"', match[1])), 'label': match[2], 'sourceLine': number,
                          'lossyExactId': match[4] in ll_ids, 'evidence': 'MENU_CATALOG_ONLY; not runtime availability'})
with (out / 'photocraft-menu-catalog.csv').open('w', newline='', encoding='utf-8-sig') as f:
    writer = csv.DictWriter(f, fieldnames=['id', 'menu', 'label', 'sourceLine', 'lossyExactId', 'evidence'])
    writer.writeheader()
    writer.writerows(menu_rows)
print(f'{len(menu_rows)} menu catalog entries (including entries that may be disabled).')
print(f'{len(tools)} tools; {len(unique)} command ID occurrences; {len(sources)} source hashes. Output: {out}')
