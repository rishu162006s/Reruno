import unittest

from pydantic import ValidationError

from .explanation_logic import validate_explanation_evidence
from .explanation_schema import Explanation


class ExplanationSchemaTests(unittest.TestCase):
    def test_schema_accepts_the_required_structured_response(self) -> None:
        result = Explanation.model_validate({
            "causeCategory": "timing",
            "explanation": "The timer perturbation reproduced the matching failure.",
            "evidenceCited": ["stack-1", "run-1"],
            "suggestedFix": "Replace fixed delays with condition-based waits.",
            "confidence": "suspected",
        })

        self.assertEqual(result.causeCategory, "timing")
        self.assertLessEqual(len(result.explanation.splitlines()), 2)

    def test_schema_rejects_more_than_two_explanation_lines(self) -> None:
        with self.assertRaises(ValidationError):
            Explanation.model_validate({
                "causeCategory": "timing",
                "explanation": "First line.\nSecond line.\nThird line.",
                "evidenceCited": ["stack-1"],
                "suggestedFix": "Use a condition-based wait.",
                "confidence": "suspected",
            })

    def test_schema_rejects_unknown_fields_and_invalid_categories(self) -> None:
        response = {
            "causeCategory": "made_up",
            "explanation": "The evidence points to a timer race.",
            "evidenceCited": ["stack-1"],
            "suggestedFix": "Use a condition-based wait.",
            "confidence": "confirmed",
            "extra": "not allowed",
        }
        with self.assertRaises(ValidationError):
            Explanation.model_validate(response)

    def test_validation_rejects_citations_outside_the_evidence_package(self) -> None:
        result = Explanation.model_validate({
            "causeCategory": "timing",
            "explanation": "The timer perturbation reproduced the failure.",
            "evidenceCited": ["made-up"],
            "suggestedFix": "Use a condition-based wait.",
            "confidence": "confirmed",
        })
        with self.assertRaisesRegex(ValueError, "not in the evidence package"):
            validate_explanation_evidence(result, ["stack-1"], "confirmed")

    def test_validation_does_not_allow_model_to_raise_confidence(self) -> None:
        result = Explanation.model_validate({
            "causeCategory": "timing",
            "explanation": "The timer perturbation reproduced the failure.",
            "evidenceCited": ["stack-1"],
            "suggestedFix": "Use a condition-based wait.",
            "confidence": "confirmed",
        })
        with self.assertRaisesRegex(ValueError, "cannot exceed"):
            validate_explanation_evidence(result, ["stack-1"], "suspected")


if __name__ == "__main__":
    unittest.main()
