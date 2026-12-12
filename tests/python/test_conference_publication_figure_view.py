"""UNINSTALLED view/consumer tests. Mocked Node output NEVER grants source authority.

Real private generation/page bytes are optional integration fixtures, not a
replacement for the real Node derive+cold replay required before installation.
"""
import ast
import base64
import copy
from contextlib import nullcontext
import hashlib
import importlib.util
import json
import re
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve()
ROOT = next(p for p in HERE.parents if (p / 'package.json').is_file())
# This also works after installation under tests/python.
PROPOSAL = next((p for p in HERE.parents if (p / 'proposed/scripts').is_dir()), None)
SCRIPTS = (PROPOSAL / 'proposed/scripts') if PROPOSAL else ROOT / 'scripts'
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(SCRIPTS))
def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, filename)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module
view = load('conference_publication_figure_view', SCRIPTS / 'conference_publication_figure_view.py')
sys.modules['conference_publication_figure_view'] = view
pub = load('publication_figure_consumer_proposal', SCRIPTS / 'publish-conference.py')
# Parse with the actual production parser without loading publication services.
tree = ast.parse((ROOT / 'scripts/publish-to-blog.py').read_text())
shared_tree = ast.parse((ROOT / 'scripts/publish_common.py').read_text())
fn = next(n for n in shared_tree.body if isinstance(n, ast.FunctionDef) and n.name == 'parse_markdown_images')
ns = {'re': re, 'PublishDataValidationError': ValueError}
exec(compile(ast.Module(body=[fn], type_ignores=[]), '<native-image-parser>', 'exec'), ns)
parse = ns['parse_markdown_images']
context_fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == '_review_image_context_regions')
exec(compile(ast.Module(body=[context_fn], type_ignores=[]), '<native image context regions>', 'exec'), ns)
regions = ns['_review_image_context_regions']
CONFERENCE = 'interspeech-2026'
PROCESS = 'd1dcba74-6042-43cb-8352-6f81723055bc'
PRIVATE_GENERATION = ROOT / 'data/runtime/conference-publications' / CONFERENCE / PROCESS / 'generation.json'

class PublicationFigureViewTests(unittest.TestCase):
    def setUp(self):
        # For the uninstalled proposal all writes stay inside the owned O dir.
        self.temp = tempfile.TemporaryDirectory(dir=str(PROPOSAL) if PROPOSAL else None)
        self.root = Path(self.temp.name).resolve(); self.addCleanup(self.temp.cleanup)
        self.oldurl = 'https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/111111111111/figure-1.png'
        self.newurl = self.oldurl.replace('111111111111', '222222222222')
        self.paperid = 'conference:interspeech:2026:conference-paper-id:fixture'
        self.raw = '---\npaper_digest_api_reader_article_sha256: "'+'a'*64+'"\ntags: ["原标签"]\n---\n\n科学主文\n\n[![原图]('+self.oldurl+')]('+self.oldurl+')\n\n原评分与解释。\n'
        self.page = self.record('paper', self.paperid, 'content/posts/paper.md', self.raw.encode())
        self.aggregate = self.record('aggregate', None, 'content/posts/summary.md', b'---\ntitle: summary\n---\nsummary unchanged\n')
        self.image = self.record('asset', self.paperid, 'interspeech-2026/111111111111/figure-1.png', b'old image fixture bytes')
        self.bundle = {'completion': {'receiptSha256': 'b'*64}, 'state': {},
                       'files': [self.page, self.aggregate], 'imageFiles': [self.image]}
        self.pixels = self.root / 'derived.png'; self.pixels.write_bytes(b'derived fixture pixels')
        self.item = {'paperId': self.paperid, 'figureOrdinal': 1, 'figureNumber': 3,
                     'originalImagePath': self.image['path'], 'originalUrl': self.oldurl,
                     'newImagePath': 'interspeech-2026/222222222222/figure-1.png', 'newUrl': self.newurl,
                     'derivedSourcePath': str(self.pixels), 'sha256': view.sha(self.pixels.read_bytes()),
                     'size': self.pixels.stat().st_size, 'proofPath': str(self.root/'proof.json'),
                     'proofSha256': 'c'*64, 'sourceNote': '原论文 PDF 第 2 页 Figure 3（出版显示裁切）',
                     'reviewTarget': {'displayMode':'source-pdf-figure-crop-v1','pdfPage':2,'targetPrintedFigureNumber':3,
                                      'originalPdfSha256':'4'*64,'completeTargetCaption':'Figure 3: Example.'}}
        self.outcome = self.outcome_for([self.item])
    def record(self, kind, paperid, target, data):
        p = self.root / ('raw-' + view.sha(target.encode())); p.write_bytes(data)
        return {'kind': kind, 'paperId': paperid, 'path': target, 'sourcePath': str(p),
                'manifestSha256': 'd'*64, 'sourceSha256': view.sha(data), 'size': len(data)}
    def outcome_for(self, items, **extra):
        body = {**view.protocols.record_header(view.CROP_CONTRACT, view.CROP_CONTRACT), 'purpose': 'publication-display-only',
                'conferenceId': CONFERENCE, 'processId': PROCESS, 'baseGenerationSha256': 'e'*64,
                'baseGenerationFileSha256': 'f'*64, 'manifestFileSha256': '1'*64,
                'derivations': copy.deepcopy(items), 'status': 'complete', 'blocked': [],
                'unresolvedRoutes': [], 'deferredRoutes': [], 'publicationPassed': False, **extra}
        return {**body, 'derivationSha256': view.stable(body)}
    def project(self, bundle=None, outcome=None, **kw):
        return view.materialize_view(bundle or self.bundle, outcome or self.outcome,
            root=self.root, conference_id=CONFERENCE, process_id=PROCESS,
            manifest_path=str(self.root/'manifest.json'), parse_images=parse,
            read_bytes=pub.read_bytes, write_exact=pub.write_exact, **kw)
    def test_real_body_sha_both_urls_and_old_signatures_preserved(self):
        oldfiles=copy.deepcopy(self.bundle); result=self.project(); declaration=result['figurePublicationView']
        page=next(p for p in result['files'] if p['kind']=='paper'); text=Path(page['sourcePath']).read_text()
        self.assertIn('[![原图]('+self.newurl+')]('+self.newurl+')', text)
        self.assertNotIn(self.oldurl,text); self.assertIn('paper_digest_api_reader_article_sha256: "'+'a'*64+'"',text)
        self.assertIn('tags: ["原标签"]',text); self.assertTrue(text.endswith('原评分与解释。\n'))
        body=text.split('\n---\n',1)[1]; self.assertIn('paper_digest_publication_view_article_sha256: "'+view.sha(body.encode())+'"',text)
        self.assertNotEqual(page['sourceSha256'],self.page['sourceSha256'])
        self.assertIn(self.image,result['imageFiles']); self.assertEqual(len(result['imageFiles']),2)
        self.assertIn(self.aggregate,result['files']); self.assertEqual(self.bundle,oldfiles)
        replay=self.project(expected_declaration=declaration,replay=True,require_ready=True)
        self.assertEqual(replay,result)
    def test_cumulative_projection_keeps_old_assets_and_authenticates_reviewed_parent(self):
        runtime = self.root / 'data/runtime'
        old2 = self.oldurl.replace('figure-1.png', 'figure-2.png')
        new2 = old2.replace('111111111111', '333333333333')
        self.raw += '\n[![second](' + old2 + ')](' + old2 + ')\n'
        self.page = self.record('paper', self.paperid, 'content/posts/paper.md', self.raw.encode())
        image2 = self.record('asset', self.paperid, 'interspeech-2026/111111111111/figure-2.png', b'other original')
        self.bundle['files'] = [self.page, self.aggregate]
        self.bundle['imageFiles'] = [self.image, image2]
        for row in self.bundle['files'] + self.bundle['imageFiles']:
            scope = runtime / ('conference-aggregates' if row['kind'] == 'aggregate' else 'conference-page-staging')
            scope.mkdir(parents=True, exist_ok=True)
            source = Path(row['sourcePath'])
            destination = scope / source.name
            source.rename(destination)
            row['sourcePath'] = str(destination)
        first = self.project()
        first_view = first['figurePublicationView']
        generation_path = runtime / 'conference-publications' / CONFERENCE / PROCESS / 'generation.json'
        body = {'conferenceId': CONFERENCE, 'processId': PROCESS, 'files': first['files'],
                'imageFiles': first['imageFiles'], 'figurePublicationView': first_view,
                'completionReceiptSha256': self.bundle['completion']['receiptSha256']}
        body['generationSha256'] = view.stable(body)
        generation_path.write_text(json.dumps(body))
        base_physical = view.sha(generation_path.read_bytes())
        self.pixels.with_name('derived2.png').write_bytes(b'second official pixels')
        second_pixels = self.pixels.with_name('derived2.png')
        second = {**self.item, 'figureOrdinal': 2, 'originalImagePath': image2['path'],
                  'originalUrl': old2, 'newImagePath': 'interspeech-2026/333333333333/figure-2.png',
                  'newUrl': new2, 'derivedSourcePath': str(second_pixels),
                  'sha256': view.sha(second_pixels.read_bytes()), 'size': second_pixels.stat().st_size}
        outcome = self.outcome_for([self.item, second], baseGenerationSha256=body['generationSha256'],
            baseGenerationFileSha256=base_physical, parentGenerationViewSha256=first_view['viewSha256'])
        combined = self.project(outcome=outcome)
        combined_page = next(r for r in combined['files'] if r['kind'] == 'paper')
        text = Path(combined_page['sourcePath']).read_text()
        self.assertEqual([r['url'] for r in parse(text)], [self.newurl, new2])
        self.assertEqual(text.count('> **图片来源：**'), 2)
        self.assertEqual(len(combined['imageFiles']), 4)
        archive = generation_path.with_name('generation.superseded-' + base_physical[:12] + '.json')
        generation_path.rename(archive)
        live = self.project(outcome=outcome, expected_declaration=combined['figurePublicationView'], replay=True)
        self.assertEqual(live, combined)
        first_page = next(r for r in first['files'] if r['kind'] == 'paper')
        Path(first_page['sourcePath']).write_text('different actual reviewed bytes')
        with self.assertRaisesRegex(view.FigureViewRejected, 'recomputation'):
            self.project(outcome=outcome)
    def test_full_page_source_note_grammar_and_native_five_part_context(self):
        old=self.oldurl
        native='导读说明。\n\n> **看图路径：** 逐项观察。\n\n[![原论文 Figure 3：Example.]('+old+')]('+old+')\n\n*论文图 1。原论文 Figure 3：“Example.”。*\n\n完整解释段落，必须进入审查上下文。\n'
        item={**self.item,'sourceNote':'原论文 PDF 第 2 页，本文讨论 Figure 3（完整原页）'}
        projected=view.project_image_nodes(native,[item],parse)
        self.assertIn('> **图片来源：** 原论文 PDF 第 2 页，本文讨论 Figure 3（完整原页）。',projected)
        before,after=regions(native,parse(native))[0],regions(projected,parse(projected))[0]
        self.assertTrue(before['readerFigureCluster']);self.assertTrue(after['readerFigureCluster'])
        self.assertIn('完整解释段落',projected[after['start']:after['end']])
        bad={**item,'sourceNote':'原论文 PDF 第 2 页，本文讨论 Figure 3（任意新说明）'}
        with self.assertRaises(view.FigureViewRejected):view.project_image_nodes(native,[bad],parse)

    def test_attested_page_only_visible_note_target_and_native_context_preserved(self):
        self.item['sourceNote']='原论文 PDF 第 2 页，本文讨论 Figure 3（完整原页；图注未完整抽取，以原页为准）'
        self.item['reviewTarget'].update(displayMode='source-pdf-attested-source-page-only-v1',completeTargetCaption=None,captionExtractionStatus='unavailable')
        self.outcome=self.outcome_for([self.item]);result=self.project();contexts=view.review_contexts_from_generation(result)
        self.assertIsNone(contexts[self.newurl]['reviewTarget']['completeTargetCaption'])
        text=Path(next(p for p in result['files'] if p['kind']=='paper')['sourcePath']).read_text()
        self.assertIn('图注未完整抽取，以原页为准',text)
        for mode,caption in [('source-pdf-figure-crop-v1',None),('source-pdf-full-page-v1',None),('source-pdf-attested-source-page-only-v1','invented')]:
            bad=copy.deepcopy(result);target=bad['figurePublicationView']['nodeDerivation']['derivations'][0]['reviewTarget'];target['displayMode']=mode;target['completeTargetCaption']=caption
            with self.assertRaises(view.FigureViewRejected):view.review_contexts_from_generation(bad)

    def test_target_context_applies_only_to_actual_image_including_summary(self):
        result=self.project();contexts=view.review_contexts_from_generation(result)
        text=Path(next(p for p in result['files'] if p['kind']=='paper')['sourcePath']).read_text()
        self.assertEqual(set(view.review_contexts_for_page(contexts,self.page,text,parse)),{self.newurl})
        self.assertEqual(view.review_contexts_for_page(contexts,self.aggregate,'No image',parse),{})
        self.assertEqual(set(view.review_contexts_for_page(contexts,self.aggregate,text,parse)),{self.newurl})
        with self.assertRaises(view.FigureViewRejected):
            view.review_contexts_for_page(contexts,{**self.page,'paperId':'conference:other'},text,parse)

    def test_pure_fd_transform_reuses_exact_page_projection_without_granting_authority(self):
        cli=load('view_pure_transform',SCRIPTS/'conference_publication_figure_view_replay.py')
        protocol=view.protocols
        family='conference-publication-figure-view-transform-input'
        value={**protocol.record_header(family, family),
               'viewFormat':protocol.record_header(view.CONTRACT, view.CONTRACT),
               'rawPageBase64':base64.b64encode(self.raw.encode()).decode(),
               'rawPageSha256':view.sha(self.raw.encode()),'kind':'paper','paperId':self.paperid,
               'nodeDerivation':self.outcome}
        result=cli.transform(value)
        self.assertEqual(result['implementation']['nativeParserModuleSha256'],
                         hashlib.sha256((SCRIPTS/'publish_common.py').read_bytes()).hexdigest())
        page=next(p for p in self.project()['files'] if p['kind']=='paper')
        self.assertEqual(base64.b64decode(result['projectedPageBase64']),Path(page['sourcePath']).read_bytes())
        self.assertEqual(result['projectedPageSha256'],page['sourceSha256'])
        self.assertIs(result['doesNotGrantSourceOrReviewOrPublication'],True)
        projected=base64.b64decode(result['projectedPageBase64'])
        expected_page_sha=view.page_derivation_sha256([self.item])
        self.assertIn(b'paper_digest_publication_view_schema_fingerprint:',projected)
        self.assertIn(f'paper_digest_publication_view_derivation_sha256: "{expected_page_sha}"'.encode(),projected)
        self.assertNotIn(f'paper_digest_publication_view_derivation_sha256: "{self.outcome["derivationSha256"]}"'.encode(),projected)
        with self.assertRaises(ValueError):
            protocol.historical_header(view.CONTRACT, 'exact-raw-to-display-projection')
        v1_format=protocol.historical_header(view.CONTRACT, 'exact-raw-to-display-projection', None)
        archived_fp='ac79a977940c8e16d3275ff1fdbec1a412d4c933980f42b010f1149c955a812a'
        archived_format=protocol.historical_header(view.CONTRACT, 'exact-raw-to-display-projection', archived_fp)
        original=base64.b64decode(cli.transform({**value,'viewFormat':v1_format})['projectedPageBase64'])
        archived=base64.b64decode(cli.transform({**value,'viewFormat':archived_format})['projectedPageBase64'])
        self.assertNotIn(b'paper_digest_publication_view_schema_fingerprint:',original)
        self.assertIn(b'paper_digest_publication_view_contract: "conference-publication-figure-view-v1"',original)
        self.assertIn(f'paper_digest_publication_view_derivation_sha256: "{self.outcome["derivationSha256"]}"'.encode(),original)
        self.assertIn(f'paper_digest_publication_view_schema_fingerprint: "{archived_fp}"'.encode(),archived)
        self.assertIn(f'paper_digest_publication_view_derivation_sha256: "{self.outcome["derivationSha256"]}"'.encode(),archived)
        self.assertEqual(original, projected.replace(
            b'paper_digest_publication_view_contract: "conference-publication-figure-view"',
            b'paper_digest_publication_view_contract: "conference-publication-figure-view-v1"').replace(
            f'paper_digest_publication_view_schema_fingerprint: "{value["viewFormat"]["schemaFingerprint"]}"\n'.encode(),b'').replace(
            f'paper_digest_publication_view_derivation_sha256: "{expected_page_sha}"'.encode(),
            f'paper_digest_publication_view_derivation_sha256: "{self.outcome["derivationSha256"]}"'.encode()))
        self.assertEqual(archived, projected.replace(
            f'paper_digest_publication_view_schema_fingerprint: "{value["viewFormat"]["schemaFingerprint"]}"'.encode(),
            f'paper_digest_publication_view_schema_fingerprint: "{archived_fp}"'.encode()).replace(
            f'paper_digest_publication_view_derivation_sha256: "{expected_page_sha}"'.encode(),
            f'paper_digest_publication_view_derivation_sha256: "{self.outcome["derivationSha256"]}"'.encode()))
        for bad in [{**value,'rawPageSha256':'0'*64},{**value,'kind':'asset'},
                    {**value,'path':'/arbitrary/path'},{**value,'nodeDerivation':{**self.outcome,'derivationSha256':'0'*64}}]:
            with self.assertRaises(ValueError):cli.transform(bad)
        noimage={**value,'kind':'aggregate','paperId':None,'rawPageBase64':base64.b64encode(b'No image').decode(),'rawPageSha256':view.sha(b'No image')}
        self.assertEqual(base64.b64decode(cli.transform(noimage)['projectedPageBase64']),b'No image')
        declaration=self.project()['figurePublicationView']
        self.assertEqual(declaration['rawFiles'],view.records(self.bundle['files']))
        self.assertEqual(declaration['rawImageFiles'],view.records(self.bundle['imageFiles']))

    def test_native_parser_requires_unique_actual_shared_function_and_exact_publisher_import(self):
        cli=load('view_pure_shared_parser',SCRIPTS/'conference_publication_figure_view_replay.py')
        parser, digest=cli.native_parser()
        self.assertEqual(parser(self.raw),parse(self.raw))
        self.assertEqual(digest,hashlib.sha256((SCRIPTS/'publish_common.py').read_bytes()).hexdigest())
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            original=(SCRIPTS/'publish_common.py').read_bytes()
            for publisher_bytes,common_bytes,expected in (
                (b'from publish_common import parse_markdown_images\n',b'', 'missing or ambiguous'),
                (b'from publish_common import parse_markdown_images\n',original+b'\ndef parse_markdown_images(content): return []\n', 'missing or ambiguous'),
                (b'from another_module import parse_markdown_images\n',original, 'fixed shared import'),
                (b'from publish_common import parse_markdown_images\nfrom another_module import parse_markdown_images\n',original, 'fixed shared import'),
                (b'from publish_common import parse_markdown_images as renamed\n',original, 'fixed shared import'),
                (b'from publish_common import parse_markdown_images\ndef parse_markdown_images(content): return []\n',original, 'fixed shared import'),
            ):
                (root/'publish-to-blog.py').write_bytes(publisher_bytes)
                (root/'publish_common.py').write_bytes(common_bytes)
                with patch.object(cli,'__file__',str(root/'conference_publication_figure_view_replay.py')):
                    with self.assertRaisesRegex(ValueError,expected):cli.native_parser()

    def test_summary_only_changes_when_exact_image_present(self):
        same=self.project(); self.assertIn(self.aggregate,same['files'])
        aggregate=self.record('aggregate',None,self.aggregate['path'],('---\ntitle: summary\n---\n\n![图]('+self.oldurl+')\n').encode())
        b={**self.bundle,'files':[self.page,aggregate]};result=self.project(b)
        updated=next(r for r in result['files'] if r['kind']=='aggregate')
        self.assertIn(self.newurl,Path(updated['sourcePath']).read_text())
    def test_duplicate_wrapped_inline_code_and_changed_origin_rejected(self):
        for content in [self.raw+self.raw.split('\n---\n',1)[1], self.raw.replace('[![原图]', '文字[![原图]'),
                        '```\n'+self.raw+'\n```', self.raw.replace(']('+self.oldurl+')\n','](https://bad.invalid/x)\n')]:
            with self.assertRaises(view.FigureViewRejected):view.project_image_nodes(content,[self.item],parse)
        bad={**self.item,'newUrl':'https://bad.invalid/x'}
        with self.assertRaises(view.FigureViewRejected):view.project_image_nodes(self.raw,[bad],parse)
    def test_tampered_png_view_source_and_declaration_rejected(self):
        result=self.project(); declaration=result['figurePublicationView']
        edited=copy.deepcopy(declaration);edited['changedPages'][0]['publicationViewSha256']='0'*64
        with self.assertRaises(view.FigureViewRejected):self.project(expected_declaration=edited,replay=True)
        page=next(p for p in result['files'] if p['kind']=='paper');Path(page['sourcePath']).write_text('tampered')
        with self.assertRaises(view.FigureViewRejected):self.project(expected_declaration=declaration,replay=True)
        self.pixels.write_bytes(b'changed')
        with self.assertRaises(view.FigureViewRejected):self.project()
    def test_wrong_owner_collision_source_note_rejected(self):
        for update in [{'paperId':'wrong'}, {'newImagePath':self.image['path'],'newUrl':self.oldurl},
                       {'sourceNote':'自由正文'}, {'size':0}]:
            out=self.outcome_for([{**self.item,**update}])
            with self.assertRaises(view.FigureViewRejected):self.project(outcome=out)
    def test_partial_can_build_view_but_cannot_publish(self):
        outcome=self.outcome_for([self.item],status='partial',blocked=[{'reasonCode':'CROP_UNSUPPORTED_GEOMETRY'}])
        result=self.project(outcome=outcome)
        with self.assertRaises(pub.ConferencePublicationError):pub.require_publication_figure_view_ready(result)
        with self.assertRaises(view.FigureViewRejected):self.project(outcome=outcome,require_ready=True)
        unresolved=self.outcome_for([self.item],unresolvedRoutes=[{'reason':'needs source'}])
        with self.assertRaises(view.FigureViewRejected):self.project(outcome=unresolved,require_ready=True)
    def test_publisher_calls_raw_bundle_before_any_derivation(self):
        with patch.object(pub,'blog_repo',return_value=self.root),patch.object(pub,'image_repo',return_value=self.root), \
             patch.object(pub,'publication_dir',return_value=self.root),patch.object(pub,'shared_blog_repository_lock',return_value=nullcontext()), \
             patch.object(pub,'process_bundle',side_effect=RuntimeError('raw source rejected')), \
             patch.object(pub,'_publication_figure_view_bundle') as node:
            with self.assertRaisesRegex(RuntimeError,'raw source rejected'):
                pub.generate(CONFERENCE,PROCESS,figure_crop_manifest=str(self.root/'m.json'),figure_crop_base_sha='e'*64)
            node.assert_not_called()
    def generation(self,result):
        body={'contract':'conference-blog-generation-v1','version':2,'conferenceId':CONFERENCE,'processId':PROCESS,
              'completionReceiptSha256':self.bundle['completion']['receiptSha256'],'implementationSha256':'9'*64,
              'baseHead':'a'*40,'remoteMainBefore':'a'*40,'remoteIdentitySha256':'7'*64,
              'imageBaseHead':'b'*40,'imageRemoteMainBefore':'b'*40,'imageRemoteIdentitySha256':'8'*64,
              'files':result['files'],'imageFiles':result['imageFiles'],'figurePublicationView':result['figurePublicationView']}
        return {**body,'generationSha256':pub.stable(body)}
    def test_real_cli_boundary_required_fresh_replay_not_a_json_file_authority(self):
        calls=[]
        def bounded(argv, **kwargs):
            self.assertEqual(argv[1],str(self.root/'scripts/lib/conference-publication-figure-crop-replay-cli.js'))
            self.assertEqual(kwargs['pass_fds'],(int(argv[2]),))
            payload=json.loads(os.pread(int(argv[2]),16*1024*1024,0));calls.append(payload)
            self.assertEqual(payload['runtimeRoot'],str(self.root/'data/runtime'))
            self.assertNotIn('NODE_OPTIONS',kwargs['env']);self.assertNotIn('NODE_PATH',kwargs['env'])
            self.assertEqual(kwargs['env'].get('VERIFY_PROJECT_DISABLE_FILE_LOGS'),'1')
            self.assertEqual(kwargs['timeout_seconds'],3600)
            return SimpleNamespace(returncode=0,timed_out=False,output_truncated=False,
                                   stdout=json.dumps(self.outcome),stderr='')
        module=SimpleNamespace(parse_markdown_images=parse,_run_bounded_subprocess=bounded)
        with patch.object(pub,'ROOT',self.root),patch.object(pub,'RUNTIME',self.root/'data/runtime'), \
             patch.object(pub,'load_publish_to_blog',return_value=module),patch.object(pub.shutil,'which',return_value='/usr/bin/node'):
            selection={'manifestPath':str(self.root/'manifest.json'),'expectedGenerationSha256':'e'*64}
            first=pub._publication_figure_view_bundle(self.bundle,CONFERENCE,PROCESS,selection=selection)
            pub._publication_figure_view_bundle(self.bundle,CONFERENCE,PROCESS,expected=first['figurePublicationView'],replay=True)
            self.assertNotIn('expectedDerivation',calls[0]);self.assertEqual(calls[1]['expectedDerivation'],self.outcome)
            module._run_bounded_subprocess=lambda *a,**k:SimpleNamespace(returncode=1,timed_out=False,output_truncated=False,stderr='cold source rejected')
            with self.assertRaisesRegex(pub.ConferencePublicationError,'真实 Node'):
                pub._publication_figure_view_bundle(self.bundle,CONFERENCE,PROCESS,expected=first['figurePublicationView'],replay=True)

    def test_generation_validation_replays_each_time_and_rejects_self_hash_forgery(self):
        result=self.project();g=self.generation(result)
        def cold(*args,**kw):return self.project(expected_declaration=kw['expected'],replay=True)
        with patch.object(pub,'load_generation',return_value=g),patch.object(pub,'process_bundle',return_value=self.bundle), \
             patch.object(pub,'_publication_figure_view_bundle',side_effect=cold) as replay, \
             patch.object(pub,'gate_fingerprint',return_value='9'*64),patch.object(pub,'validate_conference_tag_catalogs'), \
             patch.object(pub,'transaction_snapshot',return_value={}),patch.object(pub,'target_bytes',side_effect=lambda repo,record:Path(record['sourcePath']).read_bytes()):
            pub.validate_generation(CONFERENCE,PROCESS,self.root,self.root)
            pub.validate_generation(CONFERENCE,PROCESS,self.root,self.root)
            self.assertEqual(replay.call_count,2)
            forged=copy.deepcopy(g);forged['files'][0]['sourcePath']=str(self.root/'arbitrary')
            forged['generationSha256']=pub.stable({k:v for k,v in forged.items() if k!='generationSha256'})
            with patch.object(pub,'load_generation',return_value=forged):
                with self.assertRaisesRegex(pub.ConferencePublicationError,'逐记录'):
                    pub.validate_generation(CONFERENCE,PROCESS,self.root,self.root)
    def test_actual_review_pages_receives_only_cold_generation_typed_targets(self):
        # The source/Node boundary is explicit mock here: this proves only the
        # real conference review->review_pages->shared request plumbing.
        self.item['reviewTarget']['displayMode']='source-pdf-full-page-v1'
        self.item['sourceNote']='原论文 PDF 第 2 页，本文讨论 Figure 3（完整原页）'
        self.outcome=self.outcome_for([self.item])
        result=self.project();g=self.generation(result);events=[];calls=[];dispatch=[]
        def validate(*args,**kwargs):events.append('cold generation verified');return g,{},{}
        def dispatch_pages(records,worker,workers):
            dispatch.append(([r['kind'] for r in records],workers));return [worker(r) for r in records]
        def multi(content,title,**kwargs):
            events.append('shared image review');calls.append((content,kwargs));return True,[]
        module=SimpleNamespace(parse_markdown_images=parse,split_review_content=lambda text,n:[text],
            get_blog_review_chunk_chars=lambda:100000,_llm_review_post_chunk=lambda text,*a,**k:text,
            count_blocking_review_issues=lambda issues:0,multimodal_review_images=multi)
        with patch.object(pub,'blog_repo',return_value=self.root),patch.object(pub,'image_repo',return_value=self.root), \
             patch.object(pub,'publication_dir',return_value=self.root),patch.object(pub,'PUBLICATION_ROOT',self.root/'review'), \
             patch.object(pub,'shared_blog_repository_lock',return_value=nullcontext()), \
             patch.object(pub,'validate_generation',side_effect=validate),patch.object(pub,'require_content_review_runtime'), \
             patch.object(pub,'load_publish_to_blog',return_value=module),patch.object(pub,'content_review_protocol',return_value='1'*64), \
             patch.object(pub,'_content_review_failure_index',return_value={}), \
             patch.object(pub,'interpret_readonly_text_unit',side_effect=lambda original,proposed:(True,[],proposed)), \
             patch.object(pub,'run_bounded_llm_tasks',side_effect=dispatch_pages), \
             patch.object(pub,'target_bytes',side_effect=lambda repo,record:Path(record['sourcePath']).read_bytes()), \
             patch.object(pub,'run_hugo',return_value={'status':'passed'}),patch.object(pub,'rewrite_unpublished_receipt') as seal, \
             patch.dict(os.environ,{'PAPER_ANALYZER_MODEL':'offline-mock-no-requests','PD_BLOG_REVIEW_CONCURRENCY':''}):
            pub.review(CONFERENCE,PROCESS)
        self.assertEqual(dispatch,[(['paper'],5),(['aggregate'],5)])
        sealed=json.loads(seal.call_args.args[1]);self.assertEqual([r['path'] for r in sealed['contentReview']['pages']],[r['path'] for r in pub.publication_page_files(g)])
        # 保留真实块凭证读写，确认两个页面都能从临时缓存追溯原审结果。
        with patch.object(pub, 'PUBLICATION_ROOT', self.root / 'review'):
            for page in sealed['contentReview']['pages']:
                pub.verify_page_review_details(page)
                self.assertEqual(page['reviewEvidence']['text'][0]['origin'], 'review')
        self.assertEqual(len(calls),1)
        self.assertLess(events.index('cold generation verified'),events.index('shared image review'))
        content,kwargs=calls[0];self.assertIs(kwargs['required'],True)
        targets=kwargs['publication_figure_contexts'];self.assertEqual(set(targets),{self.newurl})
        self.assertEqual(targets[self.newurl]['imageSha256'],self.item['sha256'])
        self.assertEqual(targets[self.newurl]['reviewTarget'],self.item['reviewTarget'])
        self.assertEqual(targets[self.newurl]['sourceNote'],self.item['sourceNote'])
        self.assertIn(self.newurl,content);self.assertNotIn(self.oldurl,content)

    def test_partial_review_runs_pages_but_never_seals_receipt_push_never_commits(self):
        g=self.generation(self.project(outcome=self.outcome_for([self.item],status='partial',blocked=[{'reasonCode':'CROP_UNSUPPORTED_GEOMETRY'}])))
        with patch.object(pub,'blog_repo',return_value=self.root),patch.object(pub,'image_repo',return_value=self.root), \
             patch.object(pub,'publication_dir',return_value=self.root),patch.object(pub,'shared_blog_repository_lock',side_effect=lambda *a,**k:nullcontext()), \
             patch.object(pub,'validate_generation',return_value=(g,{},{})),patch.object(pub,'require_content_review_runtime'), \
             patch.object(pub,'content_review_protocol',return_value='1'*64), \
             patch.object(pub,'target_bytes',side_effect=lambda repo,record:Path(record['sourcePath']).read_bytes()), \
             patch.object(pub,'review_pages',return_value={'status':'passed'}) as pages,patch.object(pub,'run_hugo',return_value={}), \
             patch.object(pub,'rewrite_unpublished_receipt') as seal,patch.object(pub,'commit_delta') as commit:
            with self.assertRaisesRegex(pub.ConferencePublicationError,'出版图片仍有未解决问题'):
                pub.review(CONFERENCE,PROCESS)
            pages.assert_called_once();seal.assert_not_called()
            with self.assertRaises(pub.ConferencePublicationError):pub.push(CONFERENCE,PROCESS)
            commit.assert_not_called()
    def test_published_history_does_not_consume_future_pending_task(self):
        (self.root/'publish.json').write_text('{}')
        with patch.object(pub,'blog_repo',return_value=self.root),patch.object(pub,'image_repo',return_value=self.root), \
             patch.object(pub,'publication_dir',return_value=self.root),patch.object(pub,'published_state',return_value={'status':'complete'}) as history, \
             patch.object(pub,'validate_generation',side_effect=AssertionError('history called active consumer')):
            self.assertEqual(pub.publication_state(CONFERENCE,PROCESS),{'status':'complete'})
            history.assert_called_once()
    def test_first_verify_publication_seal_requires_current_source_authority(self):
        result=self.project();g=self.generation(result)
        (self.root/'generation.json').write_text('{}');(self.root/'review.json').write_text('{}')
        snapshot={'head':'a'*40,'remoteMain':'a'*40}
        def validation(*args,**kwargs):
            if kwargs.get('verify_author_sources') is False:return g,snapshot,snapshot
            raise pub.ConferencePublicationError('pending current maintenance rejected')
        with patch.object(pub,'blog_repo',return_value=self.root),patch.object(pub,'image_repo',return_value=self.root), \
             patch.object(pub,'publication_dir',return_value=self.root),patch.object(pub,'validate_generation',side_effect=validation), \
             patch.object(pub,'load_review',return_value={'contentReview':{'status':'passed'}}),patch.object(pub,'validate_review'), \
             patch.object(pub,'verify_tree'),patch.object(pub,'shared_blog_repository_lock',return_value=nullcontext()), \
             patch.object(pub,'accept_publication') as accept:
            with self.assertRaisesRegex(pub.ConferencePublicationError,'pending current'):
                pub.publication_state(CONFERENCE,PROCESS,verify_urls=True)
            accept.assert_not_called()

    def test_real_private_old_new_generation_byte_projection(self):
        candidates=[PRIVATE_GENERATION,*PRIVATE_GENERATION.parent.glob('generation.superseded-*.json')]
        matches=[]
        for filename in candidates:
            if filename.exists():
                saved=json.loads(filename.read_bytes())
                if saved.get('generationSha256')=='dd8d562256f5121ccc88bf9e4749134e3d835251775c6b21ddbe888c64707e25':
                    matches.append((filename,saved))
        if not matches:self.skipTest('private original dd8d5622 generation not available')
        self.assertEqual(len(matches),1,'private original generation is ambiguous')
        filename,g=matches[0]
        self.assertEqual(view.sha(filename.read_bytes()),'9327a412d6e2e26f503c89fe52a4f6b2904ea819f094b5b8ca08c6ee42fba05e')
        page=next(r for r in g['files'] if r.get('paperId','') and r['paperId'].endswith(':ai26_interspeech') and r['kind']=='paper')
        if not Path(page['sourcePath']).exists():self.skipTest('private original page not available')
        image=next(r for r in g['imageFiles'] if r['paperId']==page['paperId'])
        text=Path(page['sourcePath']).read_text(); url=next(r['url'] for r in parse(text) if r['url'].endswith('/'+image['path']))
        item={**self.item,'paperId':page['paperId'],'originalImagePath':image['path'],'originalUrl':url}
        item['newUrl']=url[:-len(image['path'])]+item['newImagePath']
        b={'completion':{'receiptSha256':g['completionReceiptSha256']},'files':[page,self.aggregate],'imageFiles':[image]}
        result=self.project(bundle=b,outcome=self.outcome_for([item]));new=next(r for r in result['files'] if r['kind']=='paper')
        rendered=Path(new['sourcePath']).read_text();self.assertEqual(parse(text)[0]['alt'],parse(rendered)[0]['alt'])
        self.assertIn(image,result['imageFiles']);self.assertEqual(view.sha(Path(page['sourcePath']).read_bytes()),page['sourceSha256'])
        self.assertNotEqual(new['sourceSha256'],page['sourceSha256'])
        self.assertEqual([r['readerFigureCluster'] for r in regions(text,parse(text))],
                         [r['readerFigureCluster'] for r in regions(rendered,parse(rendered))])

    def test_repo_rename_path_relocation_and_replay_preserves_declaration(self):
        base = Path(self.root) / 'audio-research-workbench'
        old_base = Path(self.root) / 'audio-paper-digest'
        sub = 'data/runtime/conference-publications/demo/file.png'
        self.assertEqual(view.relocate_path_within_root(str(old_base / sub), base), base / sub)
        self.assertTrue(view.matches_relocated_repo_path(str(old_base / sub), str(base / sub)))
        self.assertIsNone(view.relocate_path_within_root(str(Path(self.root) / 'other-repo' / sub), base))
        self.assertIsNone(view.relocate_path_within_root(str(old_base / 'data/../etc/passwd'), base))
        self.assertFalse(view.matches_relocated_repo_path(str(Path(self.root) / 'other-repo' / sub), str(base / sub)))

        # 在含 audio-research-workbench 目录名的根下验证预改名 declaration 冷重放
        renamed_root = Path(self.root) / 'audio-research-workbench'
        src_dir = renamed_root / 'data/runtime/src'
        src_dir.mkdir(parents=True)
        raw_page = src_dir / 'page.md'; raw_page.write_text(self.raw, encoding='utf-8')
        raw_img = src_dir / 'orig.png'; raw_img.write_bytes(b'\x89PNG\r\n\x1a\nold')
        derived_img = src_dir / 'derived.png'; derived_img.write_bytes(b'\x89PNG\r\n\x1a\nnew')
        manifest_file = src_dir / 'manifest.json'; manifest_file.write_text('{}', encoding='utf-8')
        page_rec = {'kind': 'paper', 'paperId': self.paperid, 'path': self.page['path'],
                    'sourcePath': str(raw_page), 'sourceSha256': view.sha(raw_page.read_bytes()), 'size': raw_page.stat().st_size}
        img_rec = {'kind': 'asset', 'paperId': self.paperid, 'path': self.image['path'],
                   'sourcePath': str(raw_img), 'sourceSha256': view.sha(raw_img.read_bytes()), 'size': raw_img.stat().st_size}
        bundle = {'completion': {'receiptSha256': 'a' * 64}, 'files': [page_rec], 'imageFiles': [img_rec]}
        item = {**self.item, 'derivedSourcePath': str(derived_img), 'sha256': view.sha(derived_img.read_bytes()),
                'size': derived_img.stat().st_size, 'proofPath': str(src_dir / 'proof.json')}
        outcome = self.outcome_for([item])
        created = view.materialize_view(bundle, outcome, root=renamed_root, conference_id=CONFERENCE,
                                        process_id=PROCESS, manifest_path=manifest_file,
                                        parse_images=parse, read_bytes=pub.read_bytes, write_exact=pub.write_exact)
        to_old = lambda s: s.replace('/audio-research-workbench/', '/audio-paper-digest/')
        old_decl = copy.deepcopy(created['figurePublicationView'])
        old_decl['manifestPath'] = to_old(old_decl['manifestPath'])
        for rec in old_decl['rawFiles'] + old_decl['rawImageFiles']:
            rec['sourcePath'] = to_old(rec['sourcePath'])
        old_decl['rawBundleSha256'] = view.stable({
            'completionReceiptSha256': bundle['completion']['receiptSha256'],
            'files': old_decl['rawFiles'], 'imageFiles': old_decl['rawImageFiles'],
        })
        old_node = copy.deepcopy(old_decl['nodeDerivation'])
        old_node['derivations'][0]['derivedSourcePath'] = to_old(old_node['derivations'][0]['derivedSourcePath'])
        old_node['derivations'][0]['proofPath'] = to_old(old_node['derivations'][0]['proofPath'])
        old_node.pop('derivationSha256')
        old_node['derivationSha256'] = view.stable(old_node)
        old_decl['nodeDerivation'] = old_node
        old_decl.pop('viewSha256')
        old_decl['viewSha256'] = view.stable(old_decl)

        replayed = view.materialize_view(bundle, outcome, root=renamed_root, conference_id=CONFERENCE,
                                         process_id=PROCESS, manifest_path=manifest_file,
                                         parse_images=parse, read_bytes=pub.read_bytes, write_exact=pub.write_exact,
                                         expected_declaration=old_decl, replay=True)
        self.assertEqual(replayed['figurePublicationView'], old_decl)

    def _stage_canonical_bundle(self, bundle):
        runtime = self.root / 'data/runtime'
        for row in bundle['files'] + bundle['imageFiles']:
            scope = runtime / ('conference-aggregates' if row['kind'] == 'aggregate' else 'conference-page-staging')
            scope.mkdir(parents=True, exist_ok=True)
            source = Path(row['sourcePath'])
            if source.parent != scope:
                destination = scope / source.name
                source.rename(destination)
                row['sourcePath'] = str(destination)
        return runtime

    def _save_generation(self, runtime, projected, completion_receipt_sha, *, supersede_previous=None):
        pub_dir = runtime / 'conference-publications' / CONFERENCE / PROCESS
        pub_dir.mkdir(parents=True, exist_ok=True)
        generation_path = pub_dir / 'generation.json'
        if supersede_previous is not None and generation_path.exists():
            generation_path.rename(pub_dir / ('generation.superseded-' + supersede_previous[:12] + '.json'))
        body = {
            'conferenceId': CONFERENCE, 'processId': PROCESS,
            'files': projected['files'], 'imageFiles': projected['imageFiles'],
            'figurePublicationView': projected['figurePublicationView'],
            'completionReceiptSha256': completion_receipt_sha,
        }
        body['generationSha256'] = view.stable(body)
        generation_path.write_text(json.dumps(body))
        return body, view.sha(generation_path.read_bytes()), generation_path

    def test_cumulative_round_keeps_untouched_derived_paper_byte_identical(self):
        paper2_id = 'conference:interspeech:2026:conference-paper-id:second'
        old2 = 'https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/interspeech-2026/444444444444/figure-1.png'
        new2 = old2.replace('444444444444', '555555555555')
        raw2 = '---\npaper_digest_api_reader_article_sha256: "' + '9' * 64 + '"\ntags: ["次标签"]\n---\n\n第二篇正文\n\n[![图2](' + old2 + ')](' + old2 + ')\n'
        page2 = self.record('paper', paper2_id, 'content/posts/paper-2.md', raw2.encode())
        image2 = self.record('asset', paper2_id, 'interspeech-2026/444444444444/figure-1.png', b'paper2 original bytes')
        bundle = {
            'completion': self.bundle['completion'], 'state': {},
            'files': [self.page, page2, self.aggregate],
            'imageFiles': [self.image, image2],
        }
        runtime = self._stage_canonical_bundle(bundle)
        r1 = self.project(bundle=bundle, outcome=self.outcome)
        r1_paper1 = next(r for r in r1['files'] if r.get('paperId') == self.paperid)
        r1_bytes = Path(r1_paper1['sourcePath']).read_bytes()
        expected_p1_sha = view.page_derivation_sha256([self.item])
        self.assertIn(f'paper_digest_publication_view_derivation_sha256: "{expected_p1_sha}"'.encode(), r1_bytes)
        gen1, gen1_phys, _ = self._save_generation(runtime, r1, bundle['completion']['receiptSha256'])

        # Round 2A: cumulative round adds paper #2; paper #1 stays byte-identical despite new global derivationSha256.
        p2_pixels = self.root / 'derived-paper2.png'
        p2_pixels.write_bytes(b'paper2 derived pixels')
        item2 = {
            **self.item, 'paperId': paper2_id, 'figureOrdinal': 1, 'figureNumber': 1,
            'originalImagePath': image2['path'], 'originalUrl': old2,
            'newImagePath': 'interspeech-2026/555555555555/figure-1.png', 'newUrl': new2,
            'derivedSourcePath': str(p2_pixels), 'sha256': view.sha(p2_pixels.read_bytes()),
            'size': p2_pixels.stat().st_size, 'proofPath': str(self.root / 'proof-p2.json'),
            'proofSha256': '7' * 64, 'sourceNote': '原论文 PDF 第 4 页 Figure 1（出版显示裁切）',
            'reviewTarget': {
                'displayMode': 'source-pdf-figure-crop-v1', 'pdfPage': 4,
                'targetPrintedFigureNumber': 1, 'originalPdfSha256': '6' * 64,
                'completeTargetCaption': 'Figure 1: Second paper.',
            },
        }
        outcome_2a = self.outcome_for(
            [self.item, item2],
            baseGenerationSha256=gen1['generationSha256'],
            baseGenerationFileSha256=gen1_phys,
            parentGenerationViewSha256=r1['figurePublicationView']['viewSha256'],
        )
        self.assertNotEqual(outcome_2a['derivationSha256'], self.outcome['derivationSha256'])
        r2a = self.project(bundle=bundle, outcome=outcome_2a)
        r2a_paper1 = next(r for r in r2a['files'] if r.get('paperId') == self.paperid)
        r2a_paper2 = next(r for r in r2a['files'] if r.get('paperId') == paper2_id)
        self.assertEqual(r2a_paper1['sourceSha256'], r1_paper1['sourceSha256'])
        self.assertEqual(Path(r2a_paper1['sourcePath']).read_bytes(), r1_bytes)
        self.assertIn(f'paper_digest_publication_view_derivation_sha256: "{view.page_derivation_sha256([item2])}"'.encode(),
                      Path(r2a_paper2['sourcePath']).read_bytes())
        self.assertEqual(self.project(bundle=bundle, outcome=outcome_2a,
                                      expected_declaration=r2a['figurePublicationView'], replay=True), r2a)

        # Round 2B: 0 new crops, only manifestFileSha256 & deferredRoutes change; paper #1 still byte-identical.
        outcome_2b = self.outcome_for(
            [self.item],
            manifestFileSha256='2' * 64,
            deferredRoutes=[{'paperId': paper2_id, 'reason': 'deferred'}],
            baseGenerationSha256=gen1['generationSha256'],
            baseGenerationFileSha256=gen1_phys,
            parentGenerationViewSha256=r1['figurePublicationView']['viewSha256'],
        )
        self.assertNotEqual(outcome_2b['derivationSha256'], self.outcome['derivationSha256'])
        r2b = self.project(bundle=bundle, outcome=outcome_2b)
        r2b_paper1 = next(r for r in r2b['files'] if r.get('paperId') == self.paperid)
        self.assertEqual(r2b_paper1['sourceSha256'], r1_paper1['sourceSha256'])
        self.assertEqual(Path(r2b_paper1['sourcePath']).read_bytes(), r1_bytes)
        self.assertEqual(self.project(bundle=bundle, outcome=outcome_2b,
                                      expected_declaration=r2b['figurePublicationView'], replay=True), r2b)

    def test_changing_any_figure_on_paper_changes_derivation_sha_and_page_sha(self):
        old2 = self.oldurl.replace('figure-1.png', 'figure-2.png')
        new2 = old2.replace('111111111111', '333333333333')
        raw_two = self.raw + '\n[![第二图](' + old2 + ')](' + old2 + ')\n'
        page_two = self.record('paper', self.paperid, 'content/posts/paper.md', raw_two.encode())
        image2 = self.record('asset', self.paperid, 'interspeech-2026/111111111111/figure-2.png', b'second orig')
        bundle = {'completion': self.bundle['completion'], 'state': {},
                  'files': [page_two, self.aggregate], 'imageFiles': [self.image, image2]}

        def project_and_extract(items):
            out = self.outcome_for(items)
            res = self.project(bundle=bundle, outcome=out)
            rec = next(r for r in res['files'] if r['kind'] == 'paper')
            text = Path(rec['sourcePath']).read_text()
            m = re.search(r'paper_digest_publication_view_derivation_sha256: "([a-f0-9]{64})"', text)
            self.assertIsNotNone(m)
            return m.group(1), rec['sourceSha256']

        base_deriv_sha, base_page_sha = project_and_extract([self.item])

        # 1. crop -> complete-page
        complete_item = copy.deepcopy(self.item)
        complete_item['sourceNote'] = '原论文 PDF 第 2 页，本文讨论 Figure 3（完整原页）'
        complete_item['reviewTarget']['displayMode'] = 'source-pdf-full-page-v1'
        deriv_sha, page_sha = project_and_extract([complete_item])
        self.assertNotEqual(deriv_sha, base_deriv_sha)
        self.assertNotEqual(page_sha, base_page_sha)

        # 2. adding 2nd figure on same paper
        px2 = self.root / 'derived-fig2.png'
        px2.write_bytes(b'second derived pixels')
        item2 = {
            **self.item, 'figureOrdinal': 2, 'figureNumber': 4,
            'originalImagePath': image2['path'], 'originalUrl': old2,
            'newImagePath': 'interspeech-2026/333333333333/figure-2.png', 'newUrl': new2,
            'derivedSourcePath': str(px2), 'sha256': view.sha(px2.read_bytes()),
            'size': px2.stat().st_size, 'proofSha256': '5' * 64,
        }
        deriv_sha, page_sha = project_and_extract([self.item, item2])
        self.assertNotEqual(deriv_sha, base_deriv_sha)
        self.assertNotEqual(page_sha, base_page_sha)

        # 3. changing proofSha256
        proof_changed = {**self.item, 'proofSha256': '8' * 64}
        deriv_sha, page_sha = project_and_extract([proof_changed])
        self.assertNotEqual(deriv_sha, base_deriv_sha)
        self.assertNotEqual(page_sha, base_page_sha)

        # 4. changing sourceNote
        note_changed = {**self.item, 'sourceNote': '原论文 PDF 第 3 页 Figure 3（出版显示裁切）'}
        deriv_sha, page_sha = project_and_extract([note_changed])
        self.assertNotEqual(deriv_sha, base_deriv_sha)
        self.assertNotEqual(page_sha, base_page_sha)

        # 5. changing derived pixel bytes / sha256
        px_alt = self.root / 'derived-alt.png'
        px_alt.write_bytes(b'altered fixture pixels')
        sha_changed = {**self.item, 'derivedSourcePath': str(px_alt),
                       'sha256': view.sha(px_alt.read_bytes()), 'size': px_alt.stat().st_size}
        deriv_sha, page_sha = project_and_extract([sha_changed])
        self.assertNotEqual(deriv_sha, base_deriv_sha)
        self.assertNotEqual(page_sha, base_page_sha)

    def test_per_page_derivation_ordering_relocation_invariance_and_validation(self):
        old2 = self.oldurl.replace('figure-1.png', 'figure-2.png')
        new2 = old2.replace('111111111111', '333333333333')
        raw_two = (self.raw + '\n[![第二图](' + old2 + ')](' + old2 + ')\n').encode()
        raw_sha = view.sha(raw_two)
        item2 = {
            **self.item, 'figureOrdinal': 2, 'figureNumber': 4,
            'originalImagePath': 'interspeech-2026/111111111111/figure-2.png', 'originalUrl': old2,
            'newImagePath': 'interspeech-2026/333333333333/figure-2.png', 'newUrl': new2,
            'proofSha256': '5' * 64,
        }
        # Ordering invariance
        self.assertEqual(view.page_derivation_sha256([self.item, item2]),
                         view.page_derivation_sha256([item2, self.item]))
        out_ab = view.project_page_bytes(raw_two, raw_sha, [self.item, item2], 'a' * 64, parse)
        out_ba = view.project_page_bytes(raw_two, raw_sha, [item2, self.item], 'b' * 64, parse)
        self.assertEqual(out_ab, out_ba)

        # Path relocation invariance (derivedSourcePath & proofPath)
        relocated_item = {
            **self.item,
            'derivedSourcePath': '/other/audio-paper-digest/data/runtime/derived.png',
            'proofPath': '/other/audio-paper-digest/data/runtime/proof.json',
        }
        relocated_item2 = {
            **item2,
            'derivedSourcePath': '/other/audio-paper-digest/data/runtime/derived2.png',
            'proofPath': '/other/audio-paper-digest/data/runtime/proof2.json',
        }
        self.assertEqual(view.page_derivation_sha256([self.item, item2]),
                         view.page_derivation_sha256([relocated_item2, relocated_item]))
        out_relocated = view.project_page_bytes(raw_two, raw_sha, [relocated_item2, relocated_item], 'c' * 64, parse)
        self.assertEqual(out_ab, out_relocated)

        # Input validation
        for bad_actions in [
            [], None, 'not-a-list', ['not-a-dict'],
            [{**self.item, 'paperId': ''}],
            [{**self.item, 'paperId': '   '}],
            [{**self.item, 'paperId': 'has space'}],
            [{**self.item, 'paperId': None}],
            [{**self.item, 'figureOrdinal': 0}],
            [{**self.item, 'figureOrdinal': -1}],
            [{**self.item, 'figureOrdinal': True}],
            [{**self.item, 'figureOrdinal': '1'}],
            [self.item, copy.deepcopy(self.item)],
            [{**self.item, 'sha256': 'short'}],
            [{**self.item, 'sha256': 'A' * 64}],
            [{**self.item, 'proofSha256': 'not-hex'}],
            [{**self.item, 'proofSha256': None}],
        ]:
            with self.assertRaises(view.FigureViewRejected):
                view.page_derivation_sha256(bad_actions)

        with self.assertRaises(view.FigureViewRejected):
            view.resolve_page_derivation_sha([self.item], 'not-a-sha')
        with self.assertRaises(view.FigureViewRejected):
            view.resolve_page_derivation_sha([self.item], 'a' * 64, {'contract': view.CONTRACT, 'schemaFingerprint': '0' * 64})

    def test_cumulative_current_child_replays_archived_ac79_parent_generation(self):
        archived_fp = 'ac79a977940c8e16d3275ff1fdbec1a412d4c933980f42b010f1149c955a812a'
        archived_header = view.protocols.historical_header(view.CONTRACT, 'exact-raw-to-display-projection', archived_fp)
        old2 = self.oldurl.replace('figure-1.png', 'figure-2.png')
        new2 = old2.replace('111111111111', '333333333333')
        self.raw += '\n[![second](' + old2 + ')](' + old2 + ')\n'
        self.page = self.record('paper', self.paperid, 'content/posts/paper.md', self.raw.encode())
        image2 = self.record('asset', self.paperid, 'interspeech-2026/111111111111/figure-2.png', b'other original')
        bundle = {'completion': self.bundle['completion'], 'state': {},
                  'files': [self.page, self.aggregate], 'imageFiles': [self.image, image2]}
        runtime = self._stage_canonical_bundle(bundle)

        # Build an authentic archived ac79a977940c... parent generation on disk.
        parent_outcome = self.outcome_for([self.item])
        parent_view_root = (runtime / 'conference-publications' / CONFERENCE / PROCESS
                            / 'figure-publication-views' / parent_outcome['derivationSha256'])
        parent_bytes = view.project_page_bytes(
            Path(self.page['sourcePath']).read_bytes(), self.page['sourceSha256'],
            [self.item], parent_outcome['derivationSha256'], parse, archived_header,
        )
        self.assertIn(f'paper_digest_publication_view_schema_fingerprint: "{archived_fp}"'.encode(), parent_bytes)
        self.assertIn(f'paper_digest_publication_view_derivation_sha256: "{parent_outcome["derivationSha256"]}"'.encode(), parent_bytes)
        parent_page_sha = view.sha(parent_bytes)
        parent_page_file = parent_view_root / (parent_page_sha + '.md')
        pub.write_exact(parent_page_file, parent_bytes)
        parent_files = view.records([
            {**self.page, 'sourcePath': str(parent_page_file), 'sourceSha256': parent_page_sha, 'size': len(parent_bytes)},
            self.aggregate,
        ])
        parent_images = view.records([
            self.image, image2,
            {'kind': 'asset', 'paperId': self.paperid, 'path': self.item['newImagePath'],
             'sourcePath': self.item['derivedSourcePath'], 'manifestSha256': self.item['proofSha256'],
             'sourceSha256': self.item['sha256'], 'size': self.item['size']},
        ])
        parent_decl = {
            **archived_header, 'conferenceId': CONFERENCE, 'processId': PROCESS,
            'manifestPath': str(self.root / 'manifest.json'), 'manifestFileSha256': parent_outcome['manifestFileSha256'],
            'baseGenerationSha256': parent_outcome['baseGenerationSha256'],
            'baseGenerationFileSha256': parent_outcome['baseGenerationFileSha256'],
            'rawBundleSha256': view.raw_identity(bundle),
            'rawFiles': view.records(bundle['files']), 'rawImageFiles': view.records(bundle['imageFiles']),
            'nodeDerivation': parent_outcome,
            'changedPages': [{'path': self.page['path'], 'paperId': self.paperid,
                              'rawPageSha256': self.page['sourceSha256'], 'publicationViewSha256': parent_page_sha}],
        }
        parent_decl['viewSha256'] = view.stable(parent_decl)
        parent_projected = {'files': parent_files, 'imageFiles': parent_images, 'figurePublicationView': parent_decl}
        parent_gen, parent_phys, _ = self._save_generation(runtime, parent_projected, bundle['completion']['receiptSha256'])

        # Child generation uses current per-page-bound-display-projection and replays archived parent cleanly.
        px2 = self.root / 'derived-child.png'
        px2.write_bytes(b'child derived pixels')
        second = {
            **self.item, 'figureOrdinal': 2, 'originalImagePath': image2['path'], 'originalUrl': old2,
            'newImagePath': 'interspeech-2026/333333333333/figure-2.png', 'newUrl': new2,
            'derivedSourcePath': str(px2), 'sha256': view.sha(px2.read_bytes()), 'size': px2.stat().st_size,
        }
        child_outcome = self.outcome_for(
            [self.item, second],
            baseGenerationSha256=parent_gen['generationSha256'],
            baseGenerationFileSha256=parent_phys,
            parentGenerationViewSha256=parent_decl['viewSha256'],
        )
        child = self.project(bundle=bundle, outcome=child_outcome)
        self.assertEqual(child['figurePublicationView']['schemaFingerprint'],
                         view.protocols.schema_fingerprint(view.CONTRACT))
        child_page = next(r for r in child['files'] if r['kind'] == 'paper')
        child_bytes = Path(child_page['sourcePath']).read_bytes()
        expected_child_page_sha = view.page_derivation_sha256([self.item, second])
        self.assertIn(f'paper_digest_publication_view_derivation_sha256: "{expected_child_page_sha}"'.encode(), child_bytes)
        self.assertNotIn(f'paper_digest_publication_view_derivation_sha256: "{child_outcome["derivationSha256"]}"'.encode(), child_bytes)

        # Supersede parent generation and verify cold replay of child still succeeds.
        self._save_generation(runtime, child, bundle['completion']['receiptSha256'], supersede_previous=parent_phys)
        replayed = self.project(bundle=bundle, outcome=child_outcome,
                                expected_declaration=child['figurePublicationView'], replay=True)
        self.assertEqual(replayed, child)

        # Tampering with archived parent bytes must still be caught.
        parent_page_file.write_bytes(b'corrupted archived view')
        with self.assertRaisesRegex(view.FigureViewRejected, 'recomputation'):
            self.project(bundle=bundle, outcome=child_outcome,
                         expected_declaration=child['figurePublicationView'], replay=True)

    def test_replay_cli_transform_matches_materialize_view_across_all_three_headers(self):
        cli = load('view_pure_transform_all_headers', SCRIPTS / 'conference_publication_figure_view_replay.py')
        protocol = view.protocols
        input_family = 'conference-publication-figure-view-transform-input'
        old2 = self.oldurl.replace('figure-1.png', 'figure-2.png')
        new2 = old2.replace('111111111111', '333333333333')
        raw_paper = self.raw + '\n[![第二图](' + old2 + ')](' + old2 + ')\n'
        raw_agg = '---\ntitle: summary\n---\n\n![汇总图](' + self.oldurl + ')\n'
        page_rec = self.record('paper', self.paperid, 'content/posts/paper.md', raw_paper.encode())
        agg_rec = self.record('aggregate', None, 'content/posts/summary.md', raw_agg.encode())
        image2 = self.record('asset', self.paperid, 'interspeech-2026/111111111111/figure-2.png', b'orig fig2')
        px2 = self.root / 'derived-all-headers-2.png'
        px2.write_bytes(b'derived fig2 pixels')
        item2 = {
            **self.item, 'figureOrdinal': 2, 'figureNumber': 4,
            'originalImagePath': image2['path'], 'originalUrl': old2,
            'newImagePath': 'interspeech-2026/333333333333/figure-2.png', 'newUrl': new2,
            'derivedSourcePath': str(px2), 'sha256': view.sha(px2.read_bytes()), 'size': px2.stat().st_size,
        }
        bundle = {'completion': self.bundle['completion'], 'state': {},
                  'files': [page_rec, agg_rec], 'imageFiles': [self.image, image2]}
        # Intentionally pass derivations out of figureOrdinal order to verify both paths match identically.
        outcome = self.outcome_for([item2, self.item])
        headers = [
            protocol.historical_header(view.CONTRACT, 'exact-raw-to-display-projection', None),
            protocol.historical_header(view.CONTRACT, 'exact-raw-to-display-projection',
                                       'ac79a977940c8e16d3275ff1fdbec1a412d4c933980f42b010f1149c955a812a'),
            protocol.record_header(view.CONTRACT, view.CONTRACT),
        ]
        for header in headers:
            with self.subTest(header=header):
                if header == protocol.record_header(view.CONTRACT, view.CONTRACT):
                    materialized = self.project(bundle=bundle, outcome=outcome)
                else:
                    # Write projected files under view_root and verify through materialize_view(..., replay=True).
                    view_root = (self.root / 'data/runtime/conference-publications' / CONFERENCE / PROCESS
                                 / 'figure-publication-views' / outcome['derivationSha256'])
                    changed = []
                    for rec, acts in ((page_rec, [item2, self.item]), (agg_rec, [self.item])):
                        raw_bytes = Path(rec['sourcePath']).read_bytes()
                        proj_bytes = view.project_page_bytes(raw_bytes, rec['sourceSha256'], acts,
                                                             outcome['derivationSha256'], parse, header)
                        pub.write_exact(view_root / (view.sha(proj_bytes) + '.md'), proj_bytes)
                        changed.append({'path': rec['path'], 'paperId': rec.get('paperId'),
                                        'rawPageSha256': rec['sourceSha256'],
                                        'publicationViewSha256': view.sha(proj_bytes)})
                    # Records in materialize_view are iterated in path-sorted order ('paper.md' before 'summary.md').
                    decl = {
                        **header, 'conferenceId': CONFERENCE, 'processId': PROCESS,
                        'manifestPath': str(self.root / 'manifest.json'), 'manifestFileSha256': outcome['manifestFileSha256'],
                        'baseGenerationSha256': outcome['baseGenerationSha256'],
                        'baseGenerationFileSha256': outcome['baseGenerationFileSha256'],
                        'rawBundleSha256': view.raw_identity(bundle),
                        'rawFiles': view.records(bundle['files']), 'rawImageFiles': view.records(bundle['imageFiles']),
                        'nodeDerivation': outcome, 'changedPages': changed,
                    }
                    decl['viewSha256'] = view.stable(decl)
                    materialized = self.project(bundle=bundle, outcome=outcome,
                                                expected_declaration=decl, replay=True)
                for rec in (page_rec, agg_rec):
                    mat_rec = next(r for r in materialized['files'] if r['path'] == rec['path'])
                    mat_bytes = Path(mat_rec['sourcePath']).read_bytes()
                    raw_bytes = Path(rec['sourcePath']).read_bytes()
                    cli_out = cli.transform({
                        **protocol.record_header(input_family, input_family),
                        'viewFormat': header,
                        'rawPageBase64': base64.b64encode(raw_bytes).decode(),
                        'rawPageSha256': rec['sourceSha256'],
                        'kind': rec['kind'], 'paperId': rec['paperId'],
                        'nodeDerivation': outcome,
                    })
                    self.assertEqual(base64.b64decode(cli_out['projectedPageBase64']), mat_bytes)
                    self.assertEqual(cli_out['projectedPageSha256'], mat_rec['sourceSha256'])

    def test_cumulative_parent_memoization_reduces_reads_and_catches_mid_run_drift(self):
        untouched_id = 'conference:interspeech:2026:conference-paper-id:untouched'
        untouched_page = self.record('paper', untouched_id, 'content/posts/untouched.md',
                                     b'---\ntitle: untouched\n---\n\nno figures changed\n')
        sidecar = self.record('sidecar', self.paperid, 'static/data/papers/fixture/citation.json', b'{"ok":true}')
        old2 = self.oldurl.replace('figure-1.png', 'figure-2.png')
        new2 = old2.replace('111111111111', '333333333333')
        old3 = self.oldurl.replace('figure-1.png', 'figure-3.png')
        new3 = old3.replace('111111111111', '444444444444')
        raw_three = self.raw + '\n[![f2](' + old2 + ')](' + old2 + ')\n\n[![f3](' + old3 + ')](' + old3 + ')\n'
        self.page = self.record('paper', self.paperid, 'content/posts/paper.md', raw_three.encode())
        image2 = self.record('asset', self.paperid, 'interspeech-2026/111111111111/figure-2.png', b'orig2')
        image3 = self.record('asset', self.paperid, 'interspeech-2026/111111111111/figure-3.png', b'orig3')
        bundle = {'completion': self.bundle['completion'], 'state': {},
                  'files': [self.page, untouched_page, self.aggregate, sidecar],
                  'imageFiles': [self.image, image2, image3]}
        runtime = self._stage_canonical_bundle(bundle)

        px2 = self.root / 'memo-derived2.png'; px2.write_bytes(b'derived 2')
        px3 = self.root / 'memo-derived3.png'; px3.write_bytes(b'derived 3')
        item2 = {**self.item, 'figureOrdinal': 2, 'originalImagePath': image2['path'], 'originalUrl': old2,
                 'newImagePath': 'interspeech-2026/333333333333/figure-2.png', 'newUrl': new2,
                 'derivedSourcePath': str(px2), 'sha256': view.sha(px2.read_bytes()), 'size': px2.stat().st_size}
        item3 = {**self.item, 'figureOrdinal': 3, 'originalImagePath': image3['path'], 'originalUrl': old3,
                 'newImagePath': 'interspeech-2026/444444444444/figure-3.png', 'newUrl': new3,
                 'derivedSourcePath': str(px3), 'sha256': view.sha(px3.read_bytes()), 'size': px3.stat().st_size}

        # Build 3 cumulative levels: gen0 -> gen1 -> gen2.
        o0 = self.outcome_for([self.item])
        r0 = self.project(bundle=bundle, outcome=o0)
        g0, g0_phys, _ = self._save_generation(runtime, r0, bundle['completion']['receiptSha256'])

        o1 = self.outcome_for([self.item, item2], baseGenerationSha256=g0['generationSha256'],
                              baseGenerationFileSha256=g0_phys,
                              parentGenerationViewSha256=r0['figurePublicationView']['viewSha256'])
        r1 = self.project(bundle=bundle, outcome=o1)
        g1, g1_phys, _ = self._save_generation(runtime, r1, bundle['completion']['receiptSha256'], supersede_previous=g0_phys)

        o2 = self.outcome_for([self.item, item2, item3], baseGenerationSha256=g1['generationSha256'],
                              baseGenerationFileSha256=g1_phys,
                              parentGenerationViewSha256=r1['figurePublicationView']['viewSha256'])
        r2 = self.project(bundle=bundle, outcome=o2)
        self._save_generation(runtime, r2, bundle['completion']['receiptSha256'], supersede_previous=g1_phys)

        # Count reads across 3-level replay: shared raw files & derived PNGs read exactly 2x (entry + exit), never 5x+.
        counts = {}
        def counting_read(path):
            key = str(Path(path))
            counts[key] = counts.get(key, 0) + 1
            return pub.read_bytes(path)

        replayed = view.materialize_view(
            bundle, o2, root=self.root, conference_id=CONFERENCE, process_id=PROCESS,
            manifest_path=str(self.root / 'manifest.json'), parse_images=parse,
            read_bytes=counting_read, write_exact=pub.write_exact,
            expected_declaration=r2['figurePublicationView'], replay=True,
        )
        self.assertEqual(replayed, r2)
        for shared_path in (self.page['sourcePath'], untouched_page['sourcePath'], self.aggregate['sourcePath'],
                            sidecar['sourcePath'], self.image['sourcePath'], str(self.pixels), str(px2)):
            self.assertEqual(counts[shared_path], 2, f'expected entry+exit read only for {shared_path}, got {counts[shared_path]}')

        # Mid-run drift on a memoized raw staging file must be caught at exit.
        target_path = Path(untouched_page['sourcePath'])
        original_untouched = target_path.read_bytes()
        mutated = False
        def drifting_read(path):
            nonlocal mutated
            data = pub.read_bytes(path)
            if not mutated and Path(path) == target_path:
                mutated = True
                target_path.write_bytes(original_untouched[:-1] + b'X')
            return data

        with self.assertRaisesRegex(view.FigureViewRejected, 'pinned file bytes changed'):
            view.materialize_view(
                bundle, o2, root=self.root, conference_id=CONFERENCE, process_id=PROCESS,
                manifest_path=str(self.root / 'manifest.json'), parse_images=parse,
                read_bytes=drifting_read, write_exact=pub.write_exact,
                expected_declaration=r2['figurePublicationView'], replay=True,
            )

        # No cross-call memoization leakage: subsequent call sees mutated bytes immediately.
        with self.assertRaisesRegex(view.FigureViewRejected, 'staging bytes differ'):
            self.project(bundle=bundle, outcome=o2, expected_declaration=r2['figurePublicationView'], replay=True)
        target_path.write_bytes(original_untouched)
        self.assertEqual(self.project(bundle=bundle, outcome=o2,
                                      expected_declaration=r2['figurePublicationView'], replay=True), r2)

if __name__=='__main__':unittest.main(verbosity=2)
