"""Curate accepted scan photos with public printing metadata, without inferring copy finishes.
Names, not individual frames, define the held-out split. Receipts provide label evidence only.
"""
import hashlib
import json
from pathlib import Path


def split_for(name):
    bucket = int(hashlib.sha256(name.split(' // ')[0].casefold().encode()).hexdigest(), 16) % 5
    return 'test' if bucket == 0 else 'validation' if bucket == 1 else 'train'


def curate(corpus, printings, evidence=None):
    """Evidence maps photo ids to {finish, source}; a promo tag is never copy evidence."""
    evidence = evidence or {}
    rows, excluded = [], []
    for line in (Path(corpus) / 'manifest.jsonl').read_text().splitlines():
        r = json.loads(line)
        p = printings.get(r.get('label_scryfall_id'))
        if r['kind'] not in ('added', 'corrected') or not p or not p.get('illustration_id') or not r.get('quad'):
            excluded.append(r['id'])
            continue
        finishes = json.loads(p['finishes'])
        promo = json.loads(p.get('promo_types') or '[]')
        proof = evidence.get(r['id'], {})
        finish = proof.get('finish') if proof.get('source') else None
        if finish and finish not in finishes:
            raise ValueError('Evidence finish is unavailable for printing')
        subtype = ('surgefoil' if finish == 'foil' and 'surgefoil' in promo else
                   finish if finish else 'unknown')
        rows.append(dict(id=r['id'], name=p['name'], scryfall_id=p['scryfall_id'],
                         illustration_id=p['illustration_id'], split=split_for(p['name']),
                         finish=finish, subtype=subtype, finish_source=proof.get('source'), catalog_finishes=finishes,
                         printing_surge='surgefoil' in promo, quad=json.loads(r['quad']),
                         created_at=r['created_at'], kind=r['kind']))
    return rows, excluded
