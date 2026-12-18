"""Evidence checks shared by the explanation service and its tests."""

from collections.abc import Iterable

from .explanation_schema import Confidence, Explanation


def parse_with_one_retry(generate, parser, validate):
    """Parse and validate model output, retrying once with the failure reason."""
    correction = None
    for attempt in range(2):
        raw_response = generate(correction)
        try:
            result = parser.parse(raw_response)
            return validate(result)
        except Exception as error:
            if attempt == 1:
                raise
            correction = (
                "Your previous response failed schema or evidence validation. "
                "Return corrected JSON only. Validation error: "
                f"{str(error)[:500]}"
            )


def validate_explanation_evidence(
    explanation: Explanation,
    evidence_ids: Iterable[str],
    campaign_confidence: Confidence,
) -> Explanation:
    """Reject citations absent from the package and unjustified confidence."""
    available_ids = set(evidence_ids)
    missing = [citation for citation in explanation.evidenceCited if citation not in available_ids]
    if missing:
        raise ValueError(
            "Explanation cited evidence IDs that are not in the evidence package: "
            + ", ".join(missing)
        )
    if campaign_confidence == "suspected" and explanation.confidence == "confirmed":
        raise ValueError("Model confidence cannot exceed campaign confidence.")
    return explanation
