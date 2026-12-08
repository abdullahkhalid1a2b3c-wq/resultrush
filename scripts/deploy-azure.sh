#!/bin/bash
# deploy-azure.sh - SE-315 Phase 3.2 Cloud Deployment
#
# Target: Resource Group rg-resultrush in polandcentral
# Creates: ACR Basic SKU, builds all 4 images, ACA Environment with Log Analytics,
#          deploys all 4 services with autoscaling, prints live HTTPS FQDNs
#
# Prerequisites:
#   - Azure CLI logged in (az login)
#   - Subscription set
#   - Key pairs available for JWT signing in a keys/ directory
#
# Usage: bash deploy-azure.sh

set -e

echo "🚀 Starting ResultRush Phase 3.2 Azure Deployment"
echo "=================================================="

# ============================================================================
# Configuration
# ============================================================================

RG_NAME="rg-resultrush"
LOCATION="polandcentral"
ACR_NAME="resultrushacr8c224e"
ACR_SKU="Basic"
ACR_PASSWORD=""

# Service names matching Dockerfiles
SERVICES=(
  "waiting-room-service"
  "lookup-service"
  "publish-service"
  "frontend"
)

# ============================================================================
# Step 1: Create Resource Group
# ============================================================================

echo ""
echo "1. Creating Resource Group: ${RG_NAME} in ${LOCATION}..."

if az group exists --name "$RG_NAME"; then
  echo "   ✅ Resource group already exists"
else
  az group create --name "$RG_NAME" --location "$LOCATION"
  echo "   ✅ Resource group created"
fi

# ============================================================================
# Step 2: Create Azure Container Registry
# ============================================================================

echo ""
echo "2. Creating Azure Container Registry: ${ACR_NAME}..."

if az acr show --name "$ACR_NAME" --resource-group "$RG_NAME" >/dev/null 2>&1; then
  echo "   ✅ ACR already exists"
  ACR_PASSWORD=$(az acr credential show --name "$ACR_NAME" --query "passwords[0].value" -o tsv)
else
  az acr create --name "$ACR_NAME" --resource-group "$RG_NAME" --sku "$ACR_SKU"
  echo "   ✅ ACR created"
  ACR_PASSWORD=$(az acr credential show --name "$ACR_NAME" --query "passwords[0].value" -o tsv)
fi

# ============================================================================
# Step 3: Build and push all 4 service images to ACR
# ============================================================================

echo ""
echo "3. Building and pushing Docker images to ACR..."

for SERVICE in "${SERVICES[@]}"; do
  echo "   Building ${SERVICE}..."

  DOCKERFILE="${SERVICE}/Dockerfile"

  az acr build \
    --registry "$ACR_NAME" \
    --image "${SERVICE}:latest" \
    -f "$DOCKERFILE" \
    . \
    >/dev/null 2>&1 || {
    echo "   ❌ Failed to build ${SERVICE}"
    exit 1
  }
  echo "   ✅ ${SERVICE} built and pushed"
done

# ============================================================================
# Step 4: Create ACA Environment with Log Analytics
# ============================================================================

echo ""
echo "4. Creating ACA Environment with Log Analytics..."

ENV_NAME="aca-env-${RANDOM}"
LOG_ANALYTICS_WORKSPACE="law-${RANDOM}"

# Create Log Analytics workspace
echo "   Creating Log Analytics workspace: ${LOG_ANALYTICS_WORKSPACE}..."
az monitor log-analytics workspace create \
  --resource-group "$RG_NAME" \
  --workspace-name "$LOG_ANALYTICS_WORKSPACE" \
  --location "$LOCATION" >/dev/null
echo "   ✅ Log Analytics workspace created"

# Create ACA Environment
echo "   Creating ACA Environment: ${ENV_NAME}..."
az containerapp env create \
  --name "$ENV_NAME" \
  --resource-group "$RG_NAME" \
  --location "$LOCATION" \
  --log-analytics-workspace "$LOG_ANALYTICS_WORKSPACE" >/dev/null
echo "   ✅ ACA Environment created"

# ============================================================================
# Step 5: Deploy all 4 microservices to ACA with autoscaling
# ============================================================================

echo ""
echo "5. Deploying microservices to ACA with autoscaling..."

# Wait a moment for environment to be ready
sleep 5

# Deploy waiting-room-service
echo "   Deploying waiting-room-service..."
az containerapp create \
  --name "waiting-room-service" \
  --resource-group "$RG_NAME" \
  --environment "$ENV_NAME" \
  --registry-server "${ACR_NAME}.azurecr.io" \
  --registry-username "$ACR_NAME" \
  --registry-password "$ACR_PASSWORD" \
  --image "${ACR_NAME}.azurecr.io/waiting-room-service:latest" \
  --cpu 0.25 \
  --memory 0.5Gi \
  --ingress external \
  --target-port 3001 \
  --min-replicas 1 \
  --max-replicas 1 \
  >/dev/null
echo "   ✅ waiting-room-service deployed"

# Deploy lookup-service
echo "   Deploying lookup-service..."
az containerapp create \
  --name "lookup-service" \
  --resource-group "$RG_NAME" \
  --environment "$ENV_NAME" \
  --registry-server "${ACR_NAME}.azurecr.io" \
  --registry-username "$ACR_NAME" \
  --registry-password "$ACR_PASSWORD" \
  --image "${ACR_NAME}.azurecr.io/lookup-service:latest" \
  --cpu 0.25 \
  --memory 0.5Gi \
  --ingress external \
  --target-port 3002 \
  --min-replicas 1 \
  --max-replicas 4 \
  --scale-rule-name http-scale \
  --scale-rule-type http \
  --scale-rule-http-concurrency 15 \
  >/dev/null
echo "   ✅ lookup-service deployed"

# Deploy publish-service
echo "   Deploying publish-service..."
az containerapp create \
  --name "publish-service" \
  --resource-group "$RG_NAME" \
  --environment "$ENV_NAME" \
  --registry-server "${ACR_NAME}.azurecr.io" \
  --registry-username "$ACR_NAME" \
  --registry-password "$ACR_PASSWORD" \
  --image "${ACR_NAME}.azurecr.io/publish-service:latest" \
  --cpu 0.25 \
  --memory 0.5Gi \
  --ingress external \
  --target-port 3003 \
  --min-replicas 1 \
  --max-replicas 1 \
  >/dev/null
echo "   ✅ publish-service deployed"

# Deploy frontend
echo "   Deploying frontend..."
az containerapp create \
  --name "frontend" \
  --resource-group "$RG_NAME" \
  --environment "$ENV_NAME" \
  --registry-server "${ACR_NAME}.azurecr.io" \
  --registry-username "$ACR_NAME" \
  --registry-password "$ACR_PASSWORD" \
  --image "${ACR_NAME}.azurecr.io/frontend:latest" \
  --cpu 0.25 \
  --memory 0.5Gi \
  --ingress external \
  --target-port 80 \
  --min-replicas 1 \
  --max-replicas 1 \
  >/dev/null
echo "   ✅ frontend deployed"

# ============================================================================
# Step 6: Print live HTTPS FQDNs
# ============================================================================

echo ""
echo "=================================================="
echo "🌐 Deployment Complete! Live HTTPS FQDNs:"
echo "=================================================="

for SERVICE in "${SERVICES[@]}"; do
  FQDN=$(az containerapp show \
    --name "$SERVICE" \
    --resource-group "$RG_NAME" \
    --query "properties.configuration.ingress.fqdn" -o tsv 2>/dev/null || echo "pending")

  # Wait if still pending
  if [ "$FQDN" = "pending" ] || [ -z "$FQDN" ]; then
    echo "   ⏳ Waiting for ${SERVICE} FQDN..."
    for i in $(seq 1 12); do
      sleep 5
      FQDN=$(az containerapp show \
        --name "$SERVICE" \
        --resource-group "$RG_NAME" \
        --query "properties.configuration.ingress.fqdn" -o tsv 2>/dev/null)
      if [ "$FQDN" != "pending" ] && [ -n "$FQDN" ]; then
        break
      fi
    done
  fi

  echo "   🔗 ${SERVICE}: https://${FQDN}"
done

echo ""
echo "=================================================="
echo "Additional useful info:"
echo "  Resource Group: ${RG_NAME}"
echo "  Location: ${LOCATION}"
echo "  ACR: ${ACR_NAME}.azurecr.io"
echo "  ACA Environment: ${ENV_NAME}"
echo "  Log Analytics: ${LOG_ANALYTICS_WORKSPACE}"
echo "=================================================="

echo ""
echo "📝 Next steps:"
echo "  1. Update .env files with ACR and ACA endpoints"
echo "  2. Test the services using the HTTPS FQDNs"
echo "  3. Run verification tests: node tests/verify-phase4.js"
echo "  4. Run load tests: node scripts/load-test.js --scenario normal"
echo "  5. Run operational demo: node scripts/operational-demo.js"
echo ""