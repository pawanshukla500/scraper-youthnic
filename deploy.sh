#!/usr/bin/env bash
set -euo pipefail

# One-command Cloud Run deploy for flipkart-offer-scraper
# Usage:
#   export PROJECT=my-gcp-project
#   export REGION=asia-south1
#   export SQL_INSTANCE=PROJECT:REGION:INSTANCE
#   export DATABASE_URL='postgresql://USER:PASS@localhost/flipkart?host=/cloudsql/...'
#   export TEAM_ACCESS_TOKEN='...'
#   export FLIPKART_EMAIL='...'
#   export FLIPKART_PASSWORD='...'
#   ./deploy.sh

: "${PROJECT:?Set PROJECT}"
: "${REGION:=asia-south1}"
: "${SQL_INSTANCE:?Set SQL_INSTANCE (PROJECT:REGION:INSTANCE)}"
: "${DATABASE_URL:?Set DATABASE_URL}"
: "${TEAM_ACCESS_TOKEN:?Set TEAM_ACCESS_TOKEN}"
: "${FLIPKART_EMAIL:?Set FLIPKART_EMAIL}"
: "${FLIPKART_PASSWORD:?Set FLIPKART_PASSWORD}"

IMAGE="gcr.io/${PROJECT}/flipkart-scraper"

echo "==> Building image ${IMAGE}"
gcloud builds submit --tag "${IMAGE}" --project "${PROJECT}"

echo "==> Deploying Cloud Run service"
gcloud run deploy flipkart-scraper \
  --image "${IMAGE}" \
  --project "${PROJECT}" \
  --region "${REGION}" \
  --add-cloudsql-instances "${SQL_INSTANCE}" \
  --set-env-vars "DATABASE_URL=${DATABASE_URL},TEAM_ACCESS_TOKEN=${TEAM_ACCESS_TOKEN},FLIPKART_EMAIL=${FLIPKART_EMAIL},FLIPKART_PASSWORD=${FLIPKART_PASSWORD},NODE_ENV=production,PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium,PUPPETEER_SKIP_DOWNLOAD=true,LOG_LEVEL=info" \
  --memory 2Gi \
  --cpu 2 \
  --timeout 900 \
  --concurrency 1 \
  --no-allow-unauthenticated \
  --min-instances 0 \
  --max-instances 1

echo "==> Ensuring migrate Cloud Run Job exists"
if ! gcloud run jobs describe flipkart-migrate --region "${REGION}" --project "${PROJECT}" >/dev/null 2>&1; then
  gcloud run jobs create flipkart-migrate \
    --image "${IMAGE}" \
    --project "${PROJECT}" \
    --region "${REGION}" \
    --command node \
    --args scripts/run-migration.js \
    --set-cloudsql-instances "${SQL_INSTANCE}" \
    --set-env-vars "DATABASE_URL=${DATABASE_URL},TEAM_ACCESS_TOKEN=${TEAM_ACCESS_TOKEN},FLIPKART_EMAIL=${FLIPKART_EMAIL},FLIPKART_PASSWORD=${FLIPKART_PASSWORD}" \
    --memory 512Mi \
    --task-timeout 120
else
  gcloud run jobs update flipkart-migrate \
    --image "${IMAGE}" \
    --project "${PROJECT}" \
    --region "${REGION}" \
    --command node \
    --args scripts/run-migration.js \
    --set-cloudsql-instances "${SQL_INSTANCE}" \
    --set-env-vars "DATABASE_URL=${DATABASE_URL},TEAM_ACCESS_TOKEN=${TEAM_ACCESS_TOKEN},FLIPKART_EMAIL=${FLIPKART_EMAIL},FLIPKART_PASSWORD=${FLIPKART_PASSWORD}"
fi

echo "==> Running migration job"
gcloud run jobs execute flipkart-migrate --region "${REGION}" --project "${PROJECT}" --wait

echo "==> Done"
gcloud run services describe flipkart-scraper --region "${REGION}" --project "${PROJECT}" --format='value(status.url)'
