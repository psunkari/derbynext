#!/usr/bin/env bash
# Deploy Hosted DerbyNext to Google Cloud Run (us-west1).
# Review variables below and run once GCP project, Cloud SQL, GCS bucket,
# and Secret Manager secrets are created (see deploy/README.md).
set -euo pipefail

PROJECT_ID="${PROJECT_ID:?Set PROJECT_ID}"
REGION="${REGION:-us-west1}"
SERVICE="${SERVICE:-derbynext}"
SQL_INSTANCE="${SQL_INSTANCE:-derbynext-pg}"
BUCKET="${BUCKET:-${PROJECT_ID}-derbynext-media}"
PUBLIC_URL="${PUBLIC_URL:?Set PUBLIC_URL (e.g. https://derbynext.app)}"
ADMIN_EMAILS="${ADMIN_EMAILS:?Set ADMIN_EMAILS}"
EMAIL_FROM="${EMAIL_FROM:-DerbyNext <noreply@derbynext.app>}"
SMTP_HOST="${SMTP_HOST:-}"
SMTP_PORT="${SMTP_PORT:-587}"
SMTP_USER="${SMTP_USER:-}"
IMAGE="us-west1-docker.pkg.dev/${PROJECT_ID}/derbynext/server:latest"

MAIL_ENV=""
MAIL_SECRET="DERBYNEXT_RESEND_API_KEY=derbynext-resend-api-key:latest"
if [[ -n "${SMTP_HOST}" ]]; then
  MAIL_ENV=",DERBYNEXT_SMTP_HOST=${SMTP_HOST},DERBYNEXT_SMTP_PORT=${SMTP_PORT}"
  if [[ -n "${SMTP_USER}" ]]; then
    MAIL_ENV="${MAIL_ENV},DERBYNEXT_SMTP_USER=${SMTP_USER}"
  fi
  MAIL_SECRET="DERBYNEXT_SMTP_PASS=derbynext-smtp-pass:latest"
fi

gcloud config set project "${PROJECT_ID}"

# 1. Build and push container image
gcloud builds submit --tag "${IMAGE}" .

# 2. Deploy Cloud Run service (--timeout 3600 keeps SSE kiosk/console streams alive)
gcloud run deploy "${SERVICE}" \
  --image "${IMAGE}" \
  --region "${REGION}" \
  --platform managed \
  --allow-unauthenticated \
  --port 8080 \
  --timeout 3600 \
  --min-instances 0 \
  --max-instances 5 \
  --add-cloudsql-instances "${PROJECT_ID}:${REGION}:${SQL_INSTANCE}" \
  --set-env-vars "DERBYNEXT_HOSTED=1,DERBYNEXT_PUBLIC_URL=${PUBLIC_URL},DERBYNEXT_ADMIN_EMAILS=${ADMIN_EMAILS},DERBYNEXT_ADMIN_EMAIL=${ADMIN_EMAILS%%,*},DERBYNEXT_MEDIA=gs://${BUCKET},DERBYNEXT_EMAIL_FROM=${EMAIL_FROM},DERBYNEXT_GCS_KEY_FILE=/secrets/gcs-key.json${MAIL_ENV}" \
  --set-secrets "DERBYNEXT_POSTGRES=derbynext-postgres:latest,DERBYNEXT_GOOGLE_CLIENT_ID=derbynext-google-client-id:latest,DERBYNEXT_GOOGLE_CLIENT_SECRET=derbynext-google-client-secret:latest,${MAIL_SECRET},/secrets/gcs-key.json=derbynext-gcs-key:latest"

# 3. Deploy/update daily 30-day retention Cloud Run Job
gcloud run jobs deploy "${SERVICE}-retention" \
  --image "${IMAGE}" \
  --region "${REGION}" \
  --set-cloudsql-instances "${PROJECT_ID}:${REGION}:${SQL_INSTANCE}" \
  --command node \
  --args="--disable-warning=ExperimentalWarning,scripts/retention.ts" \
  --set-env-vars "DERBYNEXT_HOSTED=1,DERBYNEXT_PUBLIC_URL=${PUBLIC_URL},DERBYNEXT_MEDIA=gs://${BUCKET},DERBYNEXT_EMAIL_FROM=${EMAIL_FROM},DERBYNEXT_GCS_KEY_FILE=/secrets/gcs-key.json${MAIL_ENV}" \
  --set-secrets "DERBYNEXT_POSTGRES=derbynext-postgres:latest,${MAIL_SECRET},/secrets/gcs-key.json=derbynext-gcs-key:latest"
