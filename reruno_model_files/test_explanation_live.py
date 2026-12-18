import json
import os
import unittest

from dotenv import load_dotenv

load_dotenv()

from .explanation_logic import validate_explanation_evidence
from .explanation_service import create_chain, generate_explanation

GEMINI_TOKEN = os.getenv("RERUNO_RUN_LIVE_GEMINI_TEST") == "1" and (
    os.getenv("GEMINI_API_KEY")
    or os.getenv("GOOGLE_API_KEY")
)


@unittest.skipUnless(GEMINI_TOKEN, "Set a Gemini key and RERUNO_RUN_LIVE_GEMINI_TEST=1 to run the live provider test.")
class LiveGeminiExplanationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.chain, cls.parser = create_chain()

    def test_real_gemini_response_matches_schema_and_cites_only_supplied_evidence(self) -> None:
        evidence_ids = ["source-1", "stack-1", "run-1", "failure-diff"]
        evidence = {
            "testName": "retries after a timer expires",
            "confidence": "suspected",
            "rerunSummary": {
                "validRuns": 4,
                "passedRuns": 3,
                "matchingFailures": 1,
                "recordedAttempts": 4,
            },
            "testSource": {
                "evidenceId": "source-1",
                "filePath": "test/retry.test.js",
                "source": "await new Promise(resolve => setTimeout(resolve, 20));\nexpect(done).toBe(true);",
            },
            "failureClusters": [{
                "evidenceId": "stack-1",
                "type": "AssertionError",
                "message": "expected callback to have run",
                "stackTrace": "at retry (test/retry.test.js:12:5)",
                "occurrences": 1,
            }],
            "rerunTable": [
                {"evidenceId": "run-1", "stage": "perturbation", "status": "failed", "matchingFailure": True, "perturbation": "timer_delay"},
                {"evidenceId": "run-2", "stage": "baseline", "status": "passed", "matchingFailure": False, "perturbation": None},
            ],
            "passFailDiff": {
                "failureOnly": ["expected callback to have run"],
                "passOnly": ["1 test passed"],
            },
            "environment": [{"nodeVersion": "v22.0.0", "TZ": "UTC"}],
        }

        result = generate_explanation(
            self.chain,
            self.parser,
            json.dumps(evidence, separators=(",", ":")),
            evidence_ids,
            "suspected",
        )
        validate_explanation_evidence(result, evidence_ids, "suspected")

        self.assertLessEqual(len(result.explanation.splitlines()), 2)
        self.assertTrue(result.evidenceCited)
        self.assertTrue(set(result.evidenceCited).issubset(evidence_ids))
        self.assertEqual(result.confidence, "suspected")
        print("Validated live Gemini explanation: " + result.model_dump_json())


if __name__ == "__main__":
    unittest.main()
