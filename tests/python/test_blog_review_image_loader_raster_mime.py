import base64
import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from PIL import Image

from blog_review_image_loader import (
    download_review_image,
    sniff_raster_image_mime,
    validate_image_signature,
)
from publish_common import PublishDataValidationError


def jpeg_bytes(size=(32, 16)):
    buffer = io.BytesIO()
    Image.new('RGB', size, (30, 120, 200)).save(buffer, format='JPEG')
    return buffer.getvalue()


class BlogReviewImageLoaderRasterMimeTests(unittest.TestCase):
    def test_jpeg_served_as_png_is_accepted_by_magic_and_normalized(self):
        raw = jpeg_bytes()
        self.assertEqual(sniff_raster_image_mime(raw), 'image/jpeg')
        validate_image_signature('image/png', raw)
        payload = download_review_image('https://arxiv.org/html/2612.14296v1/fig_architecture.png', hooks={
            '_validate_public_image_url': lambda _u: {'93.184.216.34'},
            'get_required_fetch_proxy': lambda: 'http://127.0.0.1:7897',
            '_resolve_proxy_addresses': lambda _p: {'127.0.0.1'},
            '_read_pinned_review_image': lambda *_a, **_kw: {
                'status': 200, 'media_type': 'image/png', 'raw': raw,
            },
        })
        self.assertEqual(payload['media_type'], 'image/jpeg')
        self.assertEqual(base64.b64decode(payload['data']), raw)

    def test_non_raster_mismatch_and_invalid_bytes_still_rejected(self):
        raw = jpeg_bytes()
        with self.assertRaisesRegex(PublishDataValidationError, 'MIME 签名不一致'):
            validate_image_signature('image/svg+xml', raw)
        with self.assertRaisesRegex(PublishDataValidationError, 'MIME 签名不一致'):
            validate_image_signature('image/png', b'<html>404 Not Found</html>')
        with self.assertRaisesRegex(PublishDataValidationError, '图片内容为空'):
            validate_image_signature('image/png', b'')


if __name__ == '__main__':
    unittest.main()
