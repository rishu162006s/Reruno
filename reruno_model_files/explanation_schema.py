"""Validated structure for concise flaky-test explanations."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


CauseCategory = Literal[
    "timing",
    "async",
    "shared_state",
    "order_dependence",
    "randomness",
    "environment",
    "resource_limits",
    "other",
]
Confidence = Literal["confirmed", "suspected"]


class Explanation(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    causeCategory: CauseCategory
    explanation: str = Field(min_length=1, max_length=280)
    evidenceCited: list[str] = Field(min_length=1, max_length=8)
    suggestedFix: str = Field(min_length=1, max_length=400)
    confidence: Confidence

    @field_validator("explanation")
    @classmethod
    def explanation_is_at_most_two_lines(cls, value: str) -> str:
        if len(value.splitlines()) > 2:
            raise ValueError("Explanation must be at most two lines.")
        return value

    @field_validator("evidenceCited")
    @classmethod
    def citations_are_nonempty(cls, value: list[str]) -> list[str]:
        if any(not citation.strip() for citation in value):
            raise ValueError("Evidence citations must not be empty.")
        return value
