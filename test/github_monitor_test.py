import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("github_monitor", Path(__file__).parents[1] / "scripts/github_monitor.py")
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)

renew_spec = importlib.util.spec_from_file_location("renew_credentials", Path(__file__).parents[1] / "scripts/renew_credentials.py")
renew = importlib.util.module_from_spec(renew_spec)
renew_spec.loader.exec_module(renew)


class QueryTests(unittest.TestCase):
    @patch.dict("os.environ", {"QFT_TOKEN": "fixture"})
    def test_zero_is_a_valid_balance(self):
        with patch.object(monitor, "api", return_value={"code": 200, "data": [{"deviceType": 2, "surplusAmount": 0}]}):
            self.assertEqual(monitor.query_balance(), 0)

    @patch.dict("os.environ", {"QFT_TOKEN": "fixture"})
    def test_expired_credentials_stop_without_network_retries(self):
        with patch.object(monitor, "api", return_value={"code": 401}) as api:
            with self.assertRaisesRegex(monitor.MonitorError, "AUTH_EXPIRED"):
                monitor.query_balance()
            self.assertEqual(api.call_count, 1)

    @patch.dict("os.environ", {"QFT_TOKEN": "fixture"})
    def test_missing_balance_is_not_zero(self):
        with patch.object(monitor, "api", return_value={"code": 200, "data": {}}):
            with self.assertRaisesRegex(monitor.MonitorError, "INVALID_BALANCE"):
                monitor.query_balance()

    @patch.dict("os.environ", {"QFT_TOKEN": "fixture"})
    def test_threshold_values_keep_cent_precision(self):
        for raw, expected in [("9.99", 999), (10, 1000), ("-0.50", -50)]:
            with self.subTest(raw=raw), patch.object(monitor, "api", return_value={"code": 200, "data": [{"deviceType": 2, "surplusAmount": raw}]}):
                self.assertEqual(monitor.query_balance(), expected)

    @patch.dict("os.environ", {"QFT_TOKEN": "fixture"})
    def test_business_errors_and_meter_selection(self):
        cases = [
            ({"code": 300, "message": "电表已进行升级，请更新APP版本后再使用。"}, "METER_UPGRADE_REQUIRED"),
            ({"code": 300, "message": "未查询到相关设备"}, "UPSTREAM_API_300"),
            ({"code": 200, "data": []}, "ELECTRICITY_METER_NOT_FOUND"),
            ({"code": 200, "data": [{"deviceType": 2}, {"deviceType": 2}]}, "AMBIGUOUS_ELECTRICITY_METERS"),
            ({"code": 200, "data": [{"deviceType": 2}]}, "INVALID_BALANCE"),
        ]
        for response, error in cases:
            with self.subTest(error=error), patch.object(monitor, "api", return_value=response), patch.object(monitor.time, "sleep"):
                with self.assertRaisesRegex(monitor.MonitorError, error):
                    monitor.query_balance()

    def test_renew_script_is_importable_and_sanitized(self):
        self.assertTrue(callable(renew.main))
        source = (Path(__file__).parents[1] / "scripts/renew_credentials.py").read_text()
        self.assertNotRegex(source, r'"account_id"\s*:\s*"[0-9a-f]{32}"')
        self.assertNotRegex(source, r'REPO\s*=\s*"[^"]+"')


if __name__ == "__main__":
    unittest.main()
