import json
from pathlib import Path
import tempfile
import unittest

from corpus_dataset import curate, split_for


class CorpusDataset(unittest.TestCase):
    def test_photo_evidence_does_not_label_other_copies(self):
        p = dict(scryfall_id='printing',name='Vanquish the Horde',illustration_id='art',finishes='["nonfoil","foil"]',promo_types='["surgefoil"]')
        with tempfile.TemporaryDirectory() as d:
            rows=[dict(id=i,kind='added',label_scryfall_id='printing',quad='[[0,0],[1,0],[1,1],[0,1]]',created_at='2026-12-01') for i in ('foil-photo','regular-photo')]
            Path(d,'manifest.jsonl').write_text('\n'.join(map(json.dumps,rows)))
            result,_=curate(d,{'printing':p},{'foil-photo':{'finish':'foil','source':'inspected photo'}})
            self.assertEqual([r['subtype'] for r in result],['surgefoil','unknown'])
            self.assertEqual(result[0]['split'],result[1]['split'])
            result,_=curate(d,{'printing':p},{'foil-photo':{'finish':'nonfoil','source':'confirmed regular'}})
            self.assertEqual(result[0]['subtype'],'nonfoil')

    def test_catalog_foil_only_does_not_prove_physical_foil(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d,'manifest.jsonl').write_text(json.dumps(dict(id='x',kind='added',label_scryfall_id='p',quad='[]',created_at='today')))
            rows,_=curate(d,{'p':dict(scryfall_id='p',name='Card',illustration_id='a',finishes='["foil"]',promo_types='["surgefoil"]')})
            self.assertEqual(rows[0]['catalog_finishes'],['foil'])
            self.assertIsNone(rows[0]['finish'])
            self.assertEqual(rows[0]['subtype'],'unknown')

    def test_unconfirmed_guesses_are_never_truth(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d,'manifest.jsonl').write_text(json.dumps(dict(id='x',kind='unconfirmed',label_scryfall_id='p',quad='[]')))
            rows,excluded=curate(d,{'p':{'illustration_id':'a'}})
            self.assertEqual(rows,[])
            self.assertEqual(excluded,['x'])

    def test_split_groups_names_not_frames_or_printings(self):
        self.assertEqual(split_for('Plains'),split_for('PLAINS'))
        self.assertEqual(split_for('Fire // Ice'),split_for('Fire'))
        self.assertEqual({split_for('Card '+str(i)) for i in range(100)}, {'train','validation','test'})

if __name__=='__main__': unittest.main()
