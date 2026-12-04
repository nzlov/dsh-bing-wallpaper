"""Exercise the high-resolution SHARP entry point without model dependencies."""

import gzip
import importlib.util
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch


SCRIPT = Path(__file__).resolve().parents[1] / "src/server/render-sharp.py"
SPEC = importlib.util.spec_from_file_location("render_sharp", SCRIPT)
render_sharp = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(render_sharp)


class RenderSharpTest(unittest.TestCase):
    def test_high_resolution_photo_encodes_one_full_image_prediction(self):
        photo = SimpleNamespace(size=(3840, 2160))
        pixels = SimpleNamespace(shape=(2160, 3840, 3))
        focal = 2461.5
        near_depth = 1.25
        scene = MagicMock()
        z = scene.mean_vectors[0, :, 2]
        z.__gt__.return_value = True
        z.isfinite.return_value = True
        scene.opacities[0].__gt__.return_value = True
        foreground = z[True]
        foreground.numel.return_value = 2
        predictor = Mock()
        predict_image = Mock(return_value=scene)
        modules = {
            "numpy": SimpleNamespace(array=Mock(return_value=pixels), quantile=Mock(return_value=near_depth)),
            "torch": MagicMock(),
            "sharp.cli.predict": SimpleNamespace(predict_image=predict_image),
            "sharp.models": SimpleNamespace(PredictorParams=Mock(), create_predictor=Mock(return_value=predictor)),
        }
        # Stand in for two already-filtered standard .splat records.
        payload = bytes(range(64))
        records = memoryview(payload).cast("B", shape=[2, 32])
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "photo.jpg"
            output = Path(directory) / "scene.bdtscene"
            checkpoint = Path(directory) / "sharp.pt"
            with (
                patch.dict(sys.modules, modules),
                patch.object(sys, "argv", [str(SCRIPT), str(source), str(output), str(checkpoint)]),
                patch.object(render_sharp, "load_source", return_value=(photo, focal)),
                patch.object(render_sharp, "splat_records", return_value=records) as encode,
            ):
                render_sharp.main()
            data = output.read_bytes()

        modules["numpy"].array.assert_called_once_with(photo)
        predict_image.assert_called_once_with(predictor, pixels, focal, modules["torch"].device.return_value)
        modules["numpy"].quantile.assert_called_once_with(foreground.cpu().numpy(), 0.1)
        encode.assert_called_once_with(scene)
        header = struct.Struct("<4sIIddI")
        self.assertEqual(header.unpack_from(data), (b"BDS1", 3840, 2160, focal, near_depth, 2))
        self.assertEqual(gzip.decompress(data[header.size:]), payload)


if __name__ == "__main__":
    unittest.main()
