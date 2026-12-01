"""Bounded real-photo art fine-tune and held-out evaluation against the live supplemented gallery.
Run from a private work directory, never the repository. See README.md, surge training.
No OCR, receipts, collection finish guesses or Scryfall reference pictures become camera inputs.
"""
import argparse
import collections
import hashlib
import json
import os
import subprocess
from pathlib import Path

import cv2
import numpy as np
import onnx
from onnx import numpy_helper
import onnxruntime as ort
import torch
import torch.nn.functional as F

from corpus_dataset import curate
from model import load_bundle_embedder


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--corpus', required=True)
    ap.add_argument('--printings', required=True)
    ap.add_argument('--bundle', required=True)
    ap.add_argument('--supplement', required=True)
    ap.add_argument('--initial', required=True)
    ap.add_argument('--evidence')
    ap.add_argument('--epochs', type=int, default=3)
    args = ap.parse_args()
    os.umask(0o077)
    if subprocess.run(['git','rev-parse','--is-inside-work-tree'], capture_output=True).returncode == 0:
        raise SystemExit('Use a private work directory outside every git checkout')
    if not 1 <= args.epochs <= 20:
        raise SystemExit('epochs must be between 1 and 20')
    torch.set_num_threads(2)
    torch.manual_seed(12)
    rng = np.random.default_rng(12)
    bundle = Path(args.bundle)
    arts = json.loads((bundle / 'arts.slim.json').read_text())
    cols = arts['columns']
    names = [r[cols.index('name')].split(' // ')[0] for r in arts['rows']]
    ills = [r[cols.index('illustration_id')] for r in arts['rows']]
    init = {t.name: numpy_helper.to_array(t) for t in onnx.load(bundle / 'search.onnx').graph.initializer}
    gallery = init['gallery'].astype(np.float32)
    frames = init['frames'].reshape(-1).astype(int)
    penalties = init['penalties'].reshape(-1).astype(np.float32)
    supplement = json.loads(Path(args.supplement).read_text())
    if supplement['bundle'] != json.loads((bundle/'manifest.json').read_text()).get('version', supplement['bundle']):
        raise ValueError('Supplement belongs to a different bundle')
    import base64
    extra = np.frombuffer(base64.b64decode(supplement['vectors']), dtype='<f2').reshape(-1, 128).astype(np.float32)
    gallery = np.concatenate([gallery, extra])
    frames = np.concatenate([frames, supplement['frames']])
    penalties = np.concatenate([penalties, supplement['penalties']])
    names += [r[supplement['columns'].index('name')].split(' // ')[0] for r in supplement['rows']]
    ills += [r[supplement['columns'].index('illustration_id')] for r in supplement['rows']]
    names, ills = np.array(names), np.array(ills)
    ps = {p['scryfall_id']:p for p in json.loads(Path(args.printings).read_text())}
    evidence = json.loads(Path(args.evidence).read_text()) if args.evidence else {}
    rows, excluded = curate(args.corpus, ps, evidence)
    rows = [r for r in rows if r['illustration_id'] in ills]
    Path('curated.json').write_text(json.dumps(dict(rows=rows, excluded=excluded), indent=2))
    print('curated',len(rows),collections.Counter((r['split'], r['subtype']) for r in rows),flush=True)
    front = ort.InferenceSession('models/front.onnx', sess_options=session_options())
    crops = []
    for r in rows:
        bgr = cv2.imread(str(Path(args.corpus) / (r['id']+'.jpg')))
        if bgr is None: raise ValueError('Missing photo '+r['id'])
        rgba = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGBA)
        crops.append(front.run(None,dict(scene=rgba, quad=np.array(r['quad'],np.float32)))[0])
    crops = np.stack(crops)
    dev = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')
    model = load_bundle_embedder()
    model.load_state_dict(torch.load(args.initial, map_location='cpu', weights_only=True))
    model.to(dev).eval()
    G = torch.from_numpy(gallery).to(dev)
    train = [i for i,r in enumerate(rows) if r['split']=='train']
    # Only the frozen initial model selects the matching frame within the labelled artwork.
    with torch.no_grad():
        targets=[]
        for i in train:
            e=model(torch.from_numpy(crops[i]).to(dev)).cpu().numpy()
            valid=np.flatnonzero(ills==rows[i]['illustration_id'])
            scores=(gallery[valid]*e[frames[valid]]).sum(1)-penalties[valid]
            target=valid[scores.argmax()]
            targets.append((i,int(target),int(frames[target])))
    def evaluate(split):
        result=[]
        model.eval()
        with torch.no_grad():
            for i,r in enumerate(rows):
                if r['split']!=split: continue
                e=model(torch.from_numpy(crops[i]).to(dev)).cpu().numpy()
                scores=(gallery*e[frames]).sum(1)-penalties
                top=int(scores.argmax()); other=scores[names!=names[top]].max()
                ok=names[top]==r['name'].split(' // ')[0]
                eligible=bool(scores[top]>=.82 or (scores[top]>=.65 and scores[top]-other>=.10))
                unknown=scores.copy();unknown[names==r['name'].split(' // ')[0]]=-3
                u=int(unknown.argmax()); lead=unknown[u]-unknown[names!=names[u]].max()
                result.append(dict(id=r['id'],subtype=r['subtype'],printing_surge=r['printing_surge'],correct=bool(ok),
                                   score=float(scores[top]),winner=str(names[top]),eligible=eligible,
                                   unknown_eligible=bool(unknown[u]>=.82 or (unknown[u]>=.65 and lead>=.10))))
        return result
    report=dict(initial_sha256=hashlib.sha256(Path(args.initial).read_bytes()).hexdigest(),
                epochs=args.epochs, seed=12, evaluation='all17-stored-quad; no cascade, turn recovery or temporal lock',
                inputs={key:hashlib.sha256(Path(path).read_bytes()).hexdigest() for key,path in dict(manifest=str(Path(args.corpus)/'manifest.jsonl'),printings=args.printings,supplement=args.supplement,evidence=args.evidence).items() if path},
                train_photos=len(train), before={s:evaluate(s) for s in ('validation','test')})
    opt=torch.optim.AdamW(model.parameters(),lr=1e-5,weight_decay=1e-4)
    for ep in range(args.epochs):
        model.train(); losses=[]
        order=rng.permutation(len(targets))
        for start in range(0,len(order),32):
            batch=[targets[i] for i in order[start:start+32]]
            x=torch.from_numpy(np.stack([crops[i,f] for i,t,f in batch])).to(dev)
            y=torch.tensor([t for i,t,f in batch],device=dev)
            emb=model(x); cos=emb@G.T
            loss=F.cross_entropy(30*(cos-.15*F.one_hot(y,len(G))),y)
            opt.zero_grad();loss.backward();opt.step(); losses.append(loss.item())
        print('epoch',ep,'loss',float(np.mean(losses)),flush=True)
    torch.save(model.cpu().state_dict(),'candidate.pt');model.to(dev)
    report['after']={s:evaluate(s) for s in ('validation','test')}
    report['candidate_sha256']=hashlib.sha256(Path('candidate.pt').read_bytes()).hexdigest()
    Path('report.json').write_text(json.dumps(report,indent=2))
    for stage in ('before','after'):
        for split,rs in report[stage].items():
            for group in ('all','surge-printing','confirmed-surge'):
                v=[r for r in rs if group=='all' or (r['printing_surge'] if group=='surge-printing' else r['subtype']=='surgefoil')]
                print(stage,split,group,len(v),'right',sum(r['correct'] for r in v),'correct eligible frames',sum(r['correct'] and r['eligible'] for r in v),'wrong eligible frames',sum(not r['correct'] and r['eligible'] for r in v),'unknown eligible frames',sum(r['unknown_eligible'] for r in v),flush=True)


def session_options():
    opts=ort.SessionOptions();opts.intra_op_num_threads=2;opts.inter_op_num_threads=1
    return opts

if __name__=='__main__': main()
