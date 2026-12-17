from contextlib import asynccontextmanager
from datetime import datetime
from hmac import compare_digest
import os
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID

import numpy as np
import xgboost as xgb
from fastapi import FastAPI, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr


MODEL_FEATURES = (
    "error_type",
    "near_timeout",
    "duration_ms",
    "duration_z_score",
    "failed_tests_in_run",
    "failure_fraction_in_run",
    "run_attempt",
    "ci_retry_passed",
    "is_default_branch",
    "same_commit_flip",
    "fail_rate_last_50",
    "flip_count_50",
    "duration_cv",
    "consecutive_passes_before",
    "retry_pass_rate",
    "same_signature_seen_before",
    "days_since_last_failure",
    "runs_in_history",
    "has_never_failed",
)

ERROR_TYPE_CODES = {
    "assertion": 0,
    "timeout": 1,
    "connection": 2,
    "other": 3,
}

EntityId = StrictStr | StrictInt
BinaryFeature = Literal[0, 1] | None


class PacketFeatures(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    error_type: Literal["timeout", "connection", "assertion", "other"]
    near_timeout: BinaryFeature
    duration_ms: float | None = Field(ge=0)
    duration_z_score: float | None
    failed_tests_in_run: int = Field(ge=0)
    failure_fraction_in_run: float | None = Field(ge=0, le=1)
    run_attempt: int = Field(ge=1)
    ci_retry_passed: BinaryFeature
    is_default_branch: BinaryFeature
    same_commit_flip: BinaryFeature
    fail_rate_last_50: float | None = Field(ge=0, le=1)
    flip_count_50: int = Field(ge=0)
    duration_cv: float | None = Field(ge=0)
    consecutive_passes_before: int = Field(ge=0)
    retry_pass_rate: float | None = Field(ge=0, le=1)
    same_signature_seen_before: BinaryFeature
    days_since_last_failure: float = Field(ge=0)
    runs_in_history: int = Field(ge=0)


class PacketRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    feature_version: Literal[1]
    packet_id: UUID
    test_id: EntityId
    repo_id: EntityId
    run_id: EntityId
    suspect_at: datetime
    features: PacketFeatures


class PredictionResponse(BaseModel):
    packet_id: UUID
    probability: float = Field(ge=0, le=1)
    model_version: str


def build_model_row(features: PacketFeatures) -> np.ndarray:
    values = features.model_dump()
    values["error_type"] = ERROR_TYPE_CODES[features.error_type]
    values["fail_rate_last_50"] = (
        0.0 if features.fail_rate_last_50 is None else features.fail_rate_last_50
    )
    values["duration_z_score"] = (
        0.0 if features.duration_z_score is None else features.duration_z_score
    )
    values["duration_cv"] = 0.0 if features.duration_cv is None else features.duration_cv
    values["ci_retry_passed"] = (
        -1.0 if features.ci_retry_passed is None else features.ci_retry_passed
    )
    values["retry_pass_rate"] = (
        -1.0 if features.retry_pass_rate is None else features.retry_pass_rate
    )
    values["has_never_failed"] = int(features.days_since_last_failure == 999.0)

    numeric_row = []
    for feature_name in MODEL_FEATURES:
        value = values.get(feature_name)
        numeric_row.append(np.nan if value is None else float(value))
    return np.asarray([numeric_row], dtype=np.float32)


@asynccontextmanager
async def lifespan(app: FastAPI):
    api_key = os.environ.get("MODEL_API_KEY")
    if not api_key or len(api_key) < 32:
        raise RuntimeError("MODEL_API_KEY must be configured with at least 32 characters.")

    model_path = Path(os.environ.get(
        "MODEL_PATH",
        str(Path(__file__).with_name("model.json")),
    ))
    booster = xgb.Booster()
    booster.load_model(str(model_path))
    if booster.num_features() != len(MODEL_FEATURES):
        raise RuntimeError(
            f"Model expects {booster.num_features()} features; "
            f"service preprocessing provides {len(MODEL_FEATURES)}."
        )
    if booster.feature_names and tuple(booster.feature_names) != MODEL_FEATURES:
        raise RuntimeError("Model feature names or order do not match the service contract.")

    app.state.booster = booster
    app.state.api_key = api_key
    app.state.model_version = os.environ.get("MODEL_VERSION", "xgb-flaky-3.4.1-v1")
    yield


app = FastAPI(
    title="Reruno Flaky-Test Prediction API",
    version="1.0.0",
    lifespan=lifespan,
)


@app.get("/health")
def health(request: Request) -> dict[str, str]:
    if not hasattr(request.app.state, "booster"):
        raise HTTPException(status_code=503, detail="Model is not loaded.")
    return {"status": "ok", "model_version": request.app.state.model_version}


@app.post("/predict", response_model=PredictionResponse)
def predict(
    packet: PacketRequest,
    request: Request,
    x_api_key: Annotated[str | None, Header()] = None,
) -> PredictionResponse:
    if not compare_digest(x_api_key or "", request.app.state.api_key):
        raise HTTPException(status_code=401, detail="Invalid API key.")

    row = build_model_row(packet.features)
    matrix = xgb.DMatrix(row, feature_names=list(MODEL_FEATURES))
    probability = float(request.app.state.booster.predict(matrix)[0])
    return PredictionResponse(
        packet_id=packet.packet_id,
        probability=probability,
        model_version=request.app.state.model_version,
    )
