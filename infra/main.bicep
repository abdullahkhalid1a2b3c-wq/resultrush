@description('Primary Azure region allowed by subscription policy')
param location string = 'polandcentral'

@description('Short unique prefix for resources')
param projectPrefix string = 'rr'

var uniqueSuffix = uniqueString(resourceGroup().id)
var cosmosAccountName = '${projectPrefix}-cosmos-${uniqueSuffix}'
var logAnalyticsName = '${projectPrefix}-logs-${uniqueSuffix}'
var appInsightsName = '${projectPrefix}-ai-${uniqueSuffix}'
var containerEnvName = '${projectPrefix}-cae-${uniqueSuffix}'

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: logAnalyticsName
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: appInsightsName
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logAnalytics.id
  }
}

resource cosmosAccount 'Microsoft.DocumentDB/databaseAccounts@2024-05-15' = {
  name: cosmosAccountName
  location: location
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    enableFreeTier: true
    consistencyPolicy: {
      defaultConsistencyLevel: 'Session'
    }
    locations: [
      {
        locationName: location
        failoverPriority: 0
        isZoneRedundant: false
      }
    ]
  }
}

resource cosmosDb 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-05-15' = {
  parent: cosmosAccount
  name: 'resultrush'
  properties: {
    resource: {
      id: 'resultrush'
    }
    options: {
      throughput: 1000
    }
  }
}

var containerNames = [
  'results'
  'batches'
  'audit'
  'rechecks'
]

resource standardContainers 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = [for name in containerNames: {
  parent: cosmosDb
  name: name
  properties: {
    resource: {
      id: name
      partitionKey: {
        paths: ['/tenant_id']
        kind: 'Hash'
      }
    }
  }
}]

resource tokensContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: cosmosDb
  name: 'tokens'
  properties: {
    resource: {
      id: 'tokens'
      partitionKey: {
        paths: ['/tenant_id']
        kind: 'Hash'
      }
      defaultTtl: -1
    }
  }
}

resource containerEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: containerEnvName
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

output cosmosAccountName string = cosmosAccount.name
output cosmosEndpoint string = cosmosAccount.properties.documentEndpoint
output containerEnvName string = containerEnv.name
output appInsightsConnectionString string = appInsights.properties.ConnectionString
