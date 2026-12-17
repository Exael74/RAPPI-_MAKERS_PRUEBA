#!/usr/bin/env bash
# Despliegue completo en AWS (us-east-1), idempotente: se puede volver a correr para actualizar.
#
#   back  → imagen de contenedor en ECR → AWS Lambda (1 GB, 60 s) → Function URL pública (HTTPS)
#   front → S3 (bucket privado) → CloudFront (HTTPS, OAC) → https://<id>.cloudfront.net
#
# Requisitos: aws CLI v2 con sesión activa, docker, y back/.env con GEMINI_API_KEY y GROQ_API_KEY.
# Uso (desde la raíz del repo):  bash infra/deploy_aws.sh
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
NAME="rappi-availability"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION" AWS_PAGER=""

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
ECR="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com"
IMAGE="$ECR/$NAME-api:latest"
FN="$NAME-api"
ROLE="$NAME-lambda-role"
BUCKET="$NAME-front-$ACCOUNT"
echo "▸ cuenta $ACCOUNT · región $REGION"

# Claves del LLM desde back/.env (nunca se versionan)
set -a; . back/.env; set +a
: "${GEMINI_API_KEY:?falta en back/.env}" "${GROQ_API_KEY:?falta en back/.env}"

# ------------------------------------------------------------------ 1. imagen → ECR
echo "▸ ECR + imagen"
aws ecr describe-repositories --repository-names "$NAME-api" >/dev/null 2>&1 \
  || aws ecr create-repository --repository-name "$NAME-api" --image-scanning-configuration scanOnPush=true >/dev/null
aws ecr put-lifecycle-policy --repository-name "$NAME-api" --lifecycle-policy-text \
  '{"rules":[{"rulePriority":1,"description":"conservar 3 imagenes","selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":3},"action":{"type":"expire"}}]}' >/dev/null
aws ecr get-login-password | docker login --username AWS --password-stdin "$ECR" >/dev/null
docker build --platform linux/amd64 --provenance=false -f back/Dockerfile -t "$IMAGE" .
docker push "$IMAGE" | tail -1

# ------------------------------------------------------------------ 2. rol IAM
echo "▸ rol IAM"
# AWS Academy (Learner Lab) no permite crear roles: se usa el LabRole preexistente.
if ROLE_ARN="$(aws iam get-role --role-name LabRole --query Role.Arn --output text 2>/dev/null)"; then
  echo "  cuenta educativa: usando LabRole"
elif ! ROLE_ARN="$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text 2>/dev/null)"; then
  ROLE_ARN="$(aws iam create-role --role-name "$ROLE" --query Role.Arn --output text \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}')"
  aws iam attach-role-policy --role-name "$ROLE" \
    --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  echo "  esperando propagación del rol…"; sleep 12
fi

# ------------------------------------------------------------------ 3. Lambda
echo "▸ Lambda"
CORS="${CORS_ORIGINS:-}"
if [ -z "$CORS" ]; then
  CF_DOMAIN="$(aws cloudfront list-distributions --query "DistributionList.Items[?Comment=='$NAME-front'].DomainName | [0]" --output text 2>/dev/null || true)"
  [ -n "$CF_DOMAIN" ] && [ "$CF_DOMAIN" != "None" ] && CORS="https://$CF_DOMAIN"
fi
env_json() {  # JSON (no shorthand): CORS_ORIGINS lleva comas
  printf '{"Variables":{"GEMINI_API_KEY":"%s","GROQ_API_KEY":"%s","CORS_ORIGINS":"%s"}}' \
    "$GEMINI_API_KEY" "$GROQ_API_KEY" "$1"
}
ENVVARS="$(env_json "${CORS:+$CORS,}http://localhost:5500")"
if aws lambda get-function --function-name "$FN" >/dev/null 2>&1; then
  aws lambda update-function-code --function-name "$FN" --image-uri "$IMAGE" >/dev/null
  aws lambda wait function-updated-v2 --function-name "$FN"
  aws lambda update-function-configuration --function-name "$FN" --environment "$ENVVARS" \
    --timeout 60 --memory-size 1024 >/dev/null
else
  aws lambda create-function --function-name "$FN" --package-type Image --code ImageUri="$IMAGE" \
    --role "$ROLE_ARN" --architectures x86_64 --timeout 60 --memory-size 1024 \
    --environment "$ENVVARS" >/dev/null
fi
aws lambda wait function-active-v2 --function-name "$FN"
aws lambda wait function-updated-v2 --function-name "$FN"

# Function URL pública (auth NONE). El CORS lo resuelve FastAPI, no la Function URL.
if ! API_URL="$(aws lambda get-function-url-config --function-name "$FN" --query FunctionUrl --output text 2>/dev/null)"; then
  API_URL="$(aws lambda create-function-url-config --function-name "$FN" --auth-type NONE --query FunctionUrl --output text)"
fi
aws lambda add-permission --function-name "$FN" --statement-id public-url --action lambda:InvokeFunctionUrl \
  --principal "*" --function-url-auth-type NONE >/dev/null 2>&1 || true
aws lambda add-permission --function-name "$FN" --statement-id public-url-invoke --action lambda:InvokeFunction \
  --principal "*" --invoked-via-function-url >/dev/null 2>&1 || true
API_URL="${API_URL%/}"
echo "  API: $API_URL"

# ------------------------------------------------------------------ 4. front → S3 + CloudFront
echo "▸ S3 + CloudFront"
aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null || aws s3api create-bucket --bucket "$BUCKET" >/dev/null
aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

BUILD="$ROOT/.build-front"; rm -rf "$BUILD"; mkdir -p "$BUILD"
cp -r front/. "$BUILD/"
sed -i "s#__PROD_API_BASE__#$API_URL#" "$BUILD/config.js"
aws s3 sync "$BUILD" "s3://$BUCKET" --delete --only-show-errors \
  --cache-control "public, max-age=300" --exclude "*.DS_Store" \n  --exclude "tests/*" --exclude "package.json" --exclude "coverage/*"
rm -rf "$BUILD"

DIST_ID="$(aws cloudfront list-distributions --query "DistributionList.Items[?Comment=='$NAME-front'].Id | [0]" --output text 2>/dev/null || true)"
if [ -z "$DIST_ID" ] || [ "$DIST_ID" = "None" ]; then
  OAC_ID="$(aws cloudfront list-origin-access-controls --query "OriginAccessControlList.Items[?Name=='$NAME-oac'].Id | [0]" --output text)"
  if [ -z "$OAC_ID" ] || [ "$OAC_ID" = "None" ]; then
    OAC_ID="$(aws cloudfront create-origin-access-control --query OriginAccessControl.Id --output text \
      --origin-access-control-config "Name=$NAME-oac,SigningProtocol=sigv4,SigningBehavior=always,OriginAccessControlOriginType=s3")"
  fi
  cat > cf.tmp.json <<JSON
{
  "CallerReference": "$NAME-$(date +%s)",
  "Comment": "$NAME-front",
  "Enabled": true,
  "DefaultRootObject": "index.html",
  "PriceClass": "PriceClass_100",
  "HttpVersion": "http2and3",
  "Origins": {"Quantity": 1, "Items": [{
    "Id": "s3-front",
    "DomainName": "$BUCKET.s3.$REGION.amazonaws.com",
    "OriginAccessControlId": "$OAC_ID",
    "S3OriginConfig": {"OriginAccessIdentity": ""}
  }]},
  "DefaultCacheBehavior": {
    "TargetOriginId": "s3-front",
    "ViewerProtocolPolicy": "redirect-to-https",
    "CachePolicyId": "658327ea-f89d-4fab-a63d-7e88639e58f6",
    "Compress": true,
    "AllowedMethods": {"Quantity": 2, "Items": ["GET", "HEAD"]}
  }
}
JSON
  DIST_ID="$(aws cloudfront create-distribution --distribution-config file://cf.tmp.json --query Distribution.Id --output text)"
  rm -f cf.tmp.json
fi
DIST_ARN="arn:aws:cloudfront::$ACCOUNT:distribution/$DIST_ID"
aws s3api put-bucket-policy --bucket "$BUCKET" --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"cloudfront.amazonaws.com\"},\"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::$BUCKET/*\",\"Condition\":{\"StringEquals\":{\"AWS:SourceArn\":\"$DIST_ARN\"}}}]}"
aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/*" >/dev/null
CF_DOMAIN="$(aws cloudfront get-distribution --id "$DIST_ID" --query Distribution.DomainName --output text)"

# ------------------------------------------------------------------ 5. CORS → dominio de CloudFront
if [ "${CORS:-}" != "https://$CF_DOMAIN" ]; then
  echo "▸ CORS → https://$CF_DOMAIN"
  aws lambda update-function-configuration --function-name "$FN" \
    --environment "$(env_json "https://$CF_DOMAIN,http://localhost:5500")" >/dev/null
  aws lambda wait function-updated-v2 --function-name "$FN"
fi

echo
echo "✔ API:   $API_URL/api/health   (docs: $API_URL/docs)"
echo "✔ Front: https://$CF_DOMAIN   (CloudFront tarda ~5 min en propagarse la primera vez)"
