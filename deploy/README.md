# Deploying Hosted DerbyNext to Google Cloud Run (`us-west1`)

## 1. Prerequisites (one-time GCP setup)
1. Enable APIs:
   ```bash
   gcloud services enable run.googleapis.com sqladmin.googleapis.com storage.googleapis.com \
     secretmanager.googleapis.com cloudbuild.googleapis.com cloudscheduler.googleapis.com \
     artifactregistry.googleapis.com iap.googleapis.com
   ```
2. Create Artifact Registry repo:
   ```bash
   gcloud artifacts repositories create derbynext --repository-format=docker --location=us-west1
   ```
3. Create Cloud SQL (Postgres 16, 7-day automated backups + PITR):
   ```bash
   gcloud sql instances create derbynext-pg --database-version=POSTGRES_16 --tier=db-f1-micro \
     --region=us-west1 --backup-start-time=03:00 --retained-backups-count=7 --enable-point-in-time-recovery
   gcloud sql databases create derbynext --instance=derbynext-pg --charset=UTF8 --collation=C
   ```
   On the `derbynext` database, enable `citext` and create the `sqlite_sum` aggregate (see `apps/server/src/db/race-db.ts` `PG_AGGREGATE` or run the server once as the admin user).
4. Create private Cloud Storage bucket & service account key:
   ```bash
   gsutil mb -l us-west1 -b on "gs://${PROJECT_ID}-derbynext-media"
   gcloud iam service-accounts create derbynext-media
   gsutil iam ch "serviceAccount:derbynext-media@${PROJECT_ID}.iam.gserviceaccount.com:objectAdmin" "gs://${PROJECT_ID}-derbynext-media"
   gcloud iam service-accounts keys create /tmp/gcs-key.json --iam-account="derbynext-media@${PROJECT_ID}.iam.gserviceaccount.com"
   gcloud secrets create derbynext-gcs-key --data-file=/tmp/gcs-key.json && rm /tmp/gcs-key.json
   ```
5. Store secrets in Secret Manager:
   - `derbynext-postgres`: `postgres://postgres:<PASS>@localhost/derbynext?host=/cloudsql/<PROJECT_ID>:us-west1:derbynext-pg`
   - `derbynext-google-client-id` & `derbynext-google-client-secret`: Google OAuth 2.0 credentials (authorized redirect URI: `https://<domain>/account/google/callback`)
   - Email secret (choose one):
     - **SMTP (e.g. IONOS)**: create `derbynext-smtp-pass` with your SMTP password, and pass `SMTP_HOST=smtp.ionos.com SMTP_USER=you@yourdomain.com` when deploying.
     - **Resend**: create `derbynext-resend-api-key` with your Resend API key.

## 2. Deploy
```bash
node --disable-warning=ExperimentalWarning scripts/generate.ts
PROJECT_ID=my-project PUBLIC_URL=https://derbynext.org ADMIN_EMAILS=you@example.com \
  SMTP_HOST=smtp.ionos.com SMTP_USER=noreply@derbynext.org EMAIL_FROM="DerbyNext <noreply@derbynext.org>" \
  bash deploy/gcp-deploy.sh
```

## 3. Schedule daily retention job & enable Cloud IAP on `/admin`
- **Cloud Scheduler** (daily at 03:00 PT):
  ```bash
  gcloud scheduler jobs create http derbynext-retention-daily --location=us-west1 \
    --schedule="0 3 * * *" --time-zone="America/Los_Angeles" \
    --uri="https://us-west1-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/${PROJECT_ID}/jobs/derbynext-retention:run" \
    --http-method=POST --oauth-service-account-email="derbynext-scheduler@${PROJECT_ID}.iam.gserviceaccount.com"
  ```
- **Cloud IAP for `/admin`**: Place Cloud Run behind an External HTTPS Load Balancer with Cloud IAP enabled for `/admin*`, and set `DERBYNEXT_REQUIRE_IAP=1` on the Cloud Run service.
- **Budget alerts**: Set a monthly billing budget alert in GCP Billing.
