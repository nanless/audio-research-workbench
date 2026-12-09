"""Parity and performance tests for C-level UTF-8 fast-paths in publish-to-blog.py."""
import json
import shutil
import subprocess
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_publish_to_blog import publish_to_blog as publisher  # noqa: E402


def _reference_javascript_json_utf8(value):
    serialized = json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(',', ':'),
    )
    normalized = []
    index = 0
    while index < len(serialized):
        code_unit = ord(serialized[index])
        if 0xD800 <= code_unit <= 0xDBFF:
            if index + 1 < len(serialized):
                low = ord(serialized[index + 1])
                if 0xDC00 <= low <= 0xDFFF:
                    normalized.append(chr(
                        0x10000 + ((code_unit - 0xD800) << 10) + (low - 0xDC00)
                    ))
                    index += 2
                    continue
            normalized.append(f'\\u{code_unit:04x}')
        elif 0xDC00 <= code_unit <= 0xDFFF:
            normalized.append(f'\\u{code_unit:04x}')
        else:
            normalized.append(serialized[index])
        index += 1
    return ''.join(normalized).encode('utf-8')


def _reference_javascript_string_utf8(value):
    normalized = []
    index = 0
    while index < len(value):
        code_unit = ord(value[index])
        if 0xD800 <= code_unit <= 0xDBFF:
            if index + 1 < len(value):
                low = ord(value[index + 1])
                if 0xDC00 <= low <= 0xDFFF:
                    normalized.append(chr(
                        0x10000 + ((code_unit - 0xD800) << 10) + (low - 0xDC00)
                    ))
                    index += 2
                    continue
            normalized.append('\ufffd')
        elif 0xDC00 <= code_unit <= 0xDFFF:
            normalized.append('\ufffd')
        else:
            normalized.append(value[index])
        index += 1
    return ''.join(normalized).encode('utf-8')


class JavascriptUtf8FastPathTest(unittest.TestCase):
    def test_bit_for_bit_parity_across_normal_astral_and_surrogate_inputs(self):
        string_cases = [
            '',
            'plain ASCII 123 !@#$%^&*()',
            '中文音频研究论文：双耳线索与频带分离 8.4%',
            'Astral emojis: 😀🎵🔬🧪 and math italic 𝑓(x) = 𝟐x',
            'Combining marks: e\u0301 and zero-width \u200b',
            '\ud800',
            '\udfff',
            'prefix-\ud800-middle-\udfff-suffix',
            'reversed-\udfff\ud800-end',
            'paired-surrogates-\ud83d\ude00-emoji',
            'mixed-\ud800-\ud83d\ude00-\udbff-\udc00-中文😀',
        ]
        for text in string_cases:
            with self.subTest(kind='string', text=repr(text)):
                self.assertEqual(
                    publisher._javascript_string_utf8(text),
                    _reference_javascript_string_utf8(text),
                )
        json_cases = [
            {'a': 1, 'b': '中文 😀', 'c': [True, False, None, 'ASCII']},
            {'loneHigh': '\ud800', 'loneLow': '\udfff', 'nested': ['\ud83d\ude00', '\udfff\ud800']},
            {'k': '正常文本', 'v': '含孤立代理\ud800和正常😀表情'},
            string_cases,
        ]
        for payload in json_cases:
            with self.subTest(kind='json', payload=repr(payload)[:80]):
                self.assertEqual(
                    publisher._javascript_json_utf8(payload),
                    _reference_javascript_json_utf8(payload),
                )

    @unittest.skipUnless(shutil.which('node'), 'Node.js unavailable')
    def test_matches_real_node_json_stringify_and_buffer_utf8_on_surrogates(self):
        # Verify exact cross-runtime SHA/byte match with Node for normal + lone surrogates.
        node_code = (
            'const s = "中文😀" + "\\ud800" + "-" + "\\udfff" + "-" + "\\ud83d\\ude00";'
            'const obj = {a: "ASCII", b: s};'
            'process.stdout.write(JSON.stringify({'
            'strHex: Buffer.from(s, "utf8").toString("hex"),'
            'jsonHex: Buffer.from(JSON.stringify(obj), "utf8").toString("hex")'
            '}));'
        )
        out = json.loads(subprocess.check_output(['node', '-e', node_code], text=True))
        py_s = '中文😀\ud800-\udfff-\ud83d\ude00'
        py_obj = {'b': py_s, 'a': 'ASCII'}
        self.assertEqual(publisher._javascript_string_utf8(py_s).hex(), out['strHex'])
        self.assertEqual(publisher._javascript_json_utf8(py_obj).hex(), out['jsonHex'])

    def test_multi_megabyte_payload_uses_c_fast_path_in_milliseconds(self):
        # ~4.5 MB UTF-8 payload (ASCII + CJK + emoji) must finish well under 0.5s.
        chunk = '音频研究工作台 Audio Research Workbench 😀 1234567890 | '
        big_str = chunk * 70_000
        self.assertGreater(len(big_str.encode('utf-8')), 4 * 1024 * 1024)
        big_obj = {'items': [chunk * 700 for _ in range(100)], 'meta': {'count': 100}}

        t0 = time.monotonic()
        encoded_str = publisher._javascript_string_utf8(big_str)
        t1 = time.monotonic()
        encoded_json = publisher._javascript_json_utf8(big_obj)
        t2 = time.monotonic()

        self.assertEqual(encoded_str, big_str.encode('utf-8'))
        self.assertGreater(len(encoded_json), 4 * 1024 * 1024)
        self.assertLess(t1 - t0, 0.5, f'_javascript_string_utf8 took {t1 - t0:.3f}s')
        self.assertLess(t2 - t1, 0.5, f'_javascript_json_utf8 took {t2 - t1:.3f}s')


if __name__ == '__main__':
    unittest.main()
