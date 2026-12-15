locals {
  admin_host = var.admin_host != null && trimspace(var.admin_host) != "" ? trimspace(var.admin_host) : "admin.${var.public_host}"

  branding = {
    company_name     = coalesce(trimspace(var.branding.company_name), "OmniSeed")
    assistant_name   = coalesce(trimspace(var.branding.assistant_name), trimspace(var.assistant_name), "OmniSeed")
    tagline          = coalesce(trimspace(var.branding.tagline), "Private AI Workspace")
    logo_url         = trimspace(var.branding.logo_url)
    favicon_url      = trimspace(var.branding.favicon_url)
    accent_color     = var.branding.accent_color
    surface_color    = var.branding.surface_color
    welcome_headline = trimspace(var.branding.welcome_headline)
    welcome_subtext  = trimspace(var.branding.welcome_subtext)
    channel_greeting = trimspace(var.branding.channel_greeting)
    support_email    = trimspace(var.branding.support_email)
  }

  models = {
    default_model           = trimspace(var.models.default_model)
    review_model            = trimspace(var.models.review_model)
    contract_review_model   = trimspace(var.models.contract_review_model)
    contract_review_enabled = var.models.contract_review_enabled
  }

  models_env = concat(
    local.models.default_model != "" ? [{ name = "OMOS_MODEL", value = local.models.default_model }] : [],
    local.models.review_model != "" ? [{ name = "OMOS_REVIEW_MODEL", value = local.models.review_model }] : [],
    local.models.contract_review_model != "" ? [{ name = "OMOS_CONTRACT_REVIEW_MODEL", value = local.models.contract_review_model }] : [],
  )

  classifier = {
    url             = trimspace(var.classifier.url)
    api             = trimspace(var.classifier.api)
    model           = trimspace(var.classifier.model)
    contract_select = trimspace(var.classifier.contract_select)
    tool_select     = var.classifier.tool_select
  }

  classifier_env = concat(
    local.classifier.url != "" ? [{ name = "OMOS_CLASSIFIER_URL", value = local.classifier.url }] : [],
    local.classifier.api != "" ? [{ name = "OMOS_CLASSIFIER_API", value = local.classifier.api }] : [],
    local.classifier.model != "" ? [{ name = "OMOS_CLASSIFIER_MODEL", value = local.classifier.model }] : [],
    local.classifier.contract_select != "" ? [{ name = "OMOS_CONTRACT_SELECT", value = local.classifier.contract_select }] : [],
    local.classifier.tool_select ? [{ name = "OMOS_TOOL_SELECT", value = "1" }] : [],
  )

  # Non-secret channel metadata (extracted cleanly via nonsensitive(); ZERO credentials included).
  telegram_enabled            = nonsensitive(var.channels.telegram.enabled != null ? var.channels.telegram.enabled : var.enable_telegram)
  telegram_bot_username       = nonsensitive(replace(trimspace(var.channels.telegram.bot_username), "/^@+/", ""))
  telegram_group_trust_mode   = nonsensitive(var.channels.telegram.group_trust_mode)
  telegram_proactive_checkins = nonsensitive(var.channels.telegram.proactive_checkins)

  whatsapp_enabled            = nonsensitive(var.channels.whatsapp.enabled != null ? var.channels.whatsapp.enabled : var.enable_whatsapp)
  whatsapp_provider           = nonsensitive(var.channels.whatsapp.provider != null ? var.channels.whatsapp.provider : var.whatsapp_provider)
  whatsapp_proactive_checkins = nonsensitive(var.channels.whatsapp.proactive_checkins)
  whatsapp_webhook_url        = "https://${var.public_host}/webhook/whatsapp/${local.whatsapp_provider}"

  whatsapp_display_number = nonsensitive(
    trimspace(var.channels.whatsapp.display_number) != "" ? trimspace(var.channels.whatsapp.display_number) : (
      local.whatsapp_provider == "vonage" ? (
        trimspace(var.channels.whatsapp.vonage.whatsapp_number) != "" ? trimspace(var.channels.whatsapp.vonage.whatsapp_number) : trimspace(lookup(var.whatsapp_secrets, "VONAGE_WHATSAPP_NUMBER", ""))
        ) : (
        local.whatsapp_provider == "twilio" ? (
          trimspace(var.channels.whatsapp.twilio.whatsapp_from) != "" ? trimspace(var.channels.whatsapp.twilio.whatsapp_from) : trimspace(lookup(var.whatsapp_secrets, "TWILIO_WHATSAPP_FROM", ""))
        ) : ""
      )
    )
  )

  channels_output = {
    telegram = {
      enabled            = local.telegram_enabled
      bot_username       = local.telegram_bot_username
      group_trust_mode   = local.telegram_group_trust_mode
      proactive_checkins = local.telegram_proactive_checkins
    }
    whatsapp = {
      enabled            = local.whatsapp_enabled
      provider           = local.whatsapp_provider
      display_number     = local.whatsapp_display_number
      webhook_url        = local.whatsapp_webhook_url
      proactive_checkins = local.whatsapp_proactive_checkins
    }
  }

  # Sensitive channel credentials (wired exclusively into Kubernetes Secrets; never exported).
  telegram_bot_token = (
    trimspace(var.channels.telegram.bot_token) != "" ? trimspace(var.channels.telegram.bot_token) : trimspace(var.telegram_bot_token)
  )

  telegram_allowed_user_ids_clean = [
    for id in var.channels.telegram.allowed_user_ids : trimspace(id) if trimspace(id) != ""
  ]

  telegram_allowed_user_id = (
    length(local.telegram_allowed_user_ids_clean) > 0 ? join(",", local.telegram_allowed_user_ids_clean) : trimspace(var.telegram_allowed_user_id)
  )

  whatsapp_vonage_secret_data = {
    WHATSAPP_PROVIDER = "vonage"
    VONAGE_API_KEY = (
      trimspace(var.channels.whatsapp.vonage.api_key) != "" ? trimspace(var.channels.whatsapp.vonage.api_key) : lookup(var.whatsapp_secrets, "VONAGE_API_KEY", "")
    )
    VONAGE_API_SECRET = (
      trimspace(var.channels.whatsapp.vonage.api_secret) != "" ? trimspace(var.channels.whatsapp.vonage.api_secret) : lookup(var.whatsapp_secrets, "VONAGE_API_SECRET", "")
    )
    VONAGE_APPLICATION_ID = (
      trimspace(var.channels.whatsapp.vonage.application_id) != "" ? trimspace(var.channels.whatsapp.vonage.application_id) : lookup(var.whatsapp_secrets, "VONAGE_APPLICATION_ID", "")
    )
    VONAGE_PRIVATE_KEY = (
      trimspace(var.channels.whatsapp.vonage.private_key) != "" ? var.channels.whatsapp.vonage.private_key : lookup(var.whatsapp_secrets, "VONAGE_PRIVATE_KEY", "")
    )
    VONAGE_WHATSAPP_NUMBER = (
      trimspace(var.channels.whatsapp.vonage.whatsapp_number) != "" ? trimspace(var.channels.whatsapp.vonage.whatsapp_number) : lookup(var.whatsapp_secrets, "VONAGE_WHATSAPP_NUMBER", "")
    )
    VONAGE_SANDBOX = (
      var.channels.whatsapp.vonage.sandbox ? "1" : lookup(var.whatsapp_secrets, "VONAGE_SANDBOX", "0")
    )
    VONAGE_SIGNATURE_SECRET = (
      trimspace(var.channels.whatsapp.vonage.signature_secret) != "" ? trimspace(var.channels.whatsapp.vonage.signature_secret) : lookup(var.whatsapp_secrets, "VONAGE_SIGNATURE_SECRET", "")
    )
  }

  whatsapp_meta_secret_data = {
    WHATSAPP_PROVIDER = "meta"
    META_WHATSAPP_TOKEN = (
      trimspace(var.channels.whatsapp.meta.access_token) != "" ? trimspace(var.channels.whatsapp.meta.access_token) : lookup(var.whatsapp_secrets, "META_WHATSAPP_TOKEN", "")
    )
    META_PHONE_NUMBER_ID = (
      trimspace(var.channels.whatsapp.meta.phone_number_id) != "" ? trimspace(var.channels.whatsapp.meta.phone_number_id) : lookup(var.whatsapp_secrets, "META_PHONE_NUMBER_ID", "")
    )
    META_VERIFY_TOKEN = (
      trimspace(var.channels.whatsapp.meta.verify_token) != "" ? trimspace(var.channels.whatsapp.meta.verify_token) : lookup(var.whatsapp_secrets, "META_VERIFY_TOKEN", "")
    )
    META_APP_SECRET = (
      trimspace(var.channels.whatsapp.meta.app_secret) != "" ? trimspace(var.channels.whatsapp.meta.app_secret) : lookup(var.whatsapp_secrets, "META_APP_SECRET", "")
    )
  }

  whatsapp_twilio_secret_data = {
    WHATSAPP_PROVIDER = "twilio"
    TWILIO_ACCOUNT_SID = (
      trimspace(var.channels.whatsapp.twilio.account_sid) != "" ? trimspace(var.channels.whatsapp.twilio.account_sid) : lookup(var.whatsapp_secrets, "TWILIO_ACCOUNT_SID", "")
    )
    TWILIO_AUTH_TOKEN = (
      trimspace(var.channels.whatsapp.twilio.auth_token) != "" ? trimspace(var.channels.whatsapp.twilio.auth_token) : lookup(var.whatsapp_secrets, "TWILIO_AUTH_TOKEN", "")
    )
    TWILIO_WHATSAPP_FROM = (
      trimspace(var.channels.whatsapp.twilio.whatsapp_from) != "" ? trimspace(var.channels.whatsapp.twilio.whatsapp_from) : lookup(var.whatsapp_secrets, "TWILIO_WHATSAPP_FROM", "")
    )
  }

  whatsapp_secret_data = merge(
    var.whatsapp_secrets,
    local.whatsapp_provider == "vonage" ? local.whatsapp_vonage_secret_data : (
      local.whatsapp_provider == "meta" ? local.whatsapp_meta_secret_data : local.whatsapp_twilio_secret_data
    ),
  )

  common_labels = {
    "app.kubernetes.io/part-of"    = "omos"
    "app.kubernetes.io/managed-by" = "terraform"
  }

  admin_cidr_block = length(var.admin_allowed_cidrs) > 0 ? "\n\n\t@blocked not remote_ip ${join(" ", var.admin_allowed_cidrs)}\n\trespond @blocked \"Forbidden\" 403" : ""
  acme_email_block = local.branding.support_email != "" ? "\n\temail ${local.branding.support_email}" : ""

  caddyfile = <<-CADDY
    {${local.acme_email_block}
    	log default {
    		exclude http.handlers.reverse_proxy
    	}
    	log reverse_proxy {
    		output stderr
    		include http.handlers.reverse_proxy
    		level ERROR
    	}
    }

    {$PUBLIC_HOST} {
    	encode zstd gzip
    	header Strict-Transport-Security "max-age=31536000; includeSubDomains"
    	redir /neo /neo/ permanent

    	# Strip client-supplied actor identity headers at the edge; only verified
    	# headers copied from telegram-bot:8090 /auth-check reach upstream.
    	request_header -X-Omos-Actor-Id
    	request_header -X-Omos-Actor-Name
    	request_header -X-Omos-Actor-Role

    	# Strict 3-origin separation: never serve /admin on the employee host.
    	handle /admin* {
    		respond "Not Found" 404
    	}

    	handle /auth/* {
    		reverse_proxy telegram-bot:8090
    	}

    	@neo_token_login {
    		path /neo*
    		query t=*
    	}
    	handle @neo_token_login {
    		reverse_proxy telegram-bot:8090
    	}

    	@web_token_login {
    		path / /web*
    		query t=*
    	}
    	handle @web_token_login {
    		reverse_proxy telegram-bot:8090
    	}

    	handle /api/* {
    		@public_branding {
    			method GET HEAD
    			path /api/branding /api/branding/logo
    		}
    		handle @public_branding {
    			reverse_proxy gateway:3220 {
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    		@api_sse_bearer {
    			header_regexp Authorization (?i)^Bearer\s+\S+
    			path /api/host/events /api/chat
    		}
    		handle @api_sse_bearer {
    			reverse_proxy gateway:3220 {
    				flush_interval -1
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    		@api_bearer {
    			header_regexp Authorization (?i)^Bearer\s+\S+
    		}
    		handle @api_bearer {
    			reverse_proxy gateway:3220 {
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    		@api_sse {
    			path /api/host/events /api/chat
    		}
    		handle @api_sse {
    			forward_auth telegram-bot:8090 {
    				uri /auth-check
    				copy_headers X-Omos-Actor-Id X-Omos-Actor-Name X-Omos-Actor-Role
    			}
    			reverse_proxy gateway:3220 {
    				flush_interval -1
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    		handle {
    			forward_auth telegram-bot:8090 {
    				uri /auth-check
    				copy_headers X-Omos-Actor-Id X-Omos-Actor-Name X-Omos-Actor-Role
    			}
    			reverse_proxy gateway:3220 {
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    	}

    	handle /vault/card/* {
    		reverse_proxy vault-broker:3230
    	}

    	handle /v1/sms/webhook {
    		reverse_proxy vault-broker:3230
    	}

    	handle /webhook/whatsapp* {
    		reverse_proxy whatsapp-bot:3250
    	}

    	handle /v1/* {
    		respond "Not Found" 404
    	}

    	handle {
    		forward_auth telegram-bot:8090 {
    			uri /auth-check
    			copy_headers X-Omos-Actor-Id X-Omos-Actor-Name X-Omos-Actor-Role
    		}
    		reverse_proxy gateway:3220 {
    			transport http {
    				keepalive 60s
    			}
    		}
    	}
    }

    # Dedicated Fleet Admin Console origin (zero cookie sharing with {$PUBLIC_HOST}).
    {$ADMIN_HOST} {
    	encode zstd gzip
    	header Strict-Transport-Security "max-age=31536000; includeSubDomains"

    	request_header -X-Omos-Actor-Id
    	request_header -X-Omos-Actor-Name
    	request_header -X-Omos-Actor-Role${local.admin_cidr_block}

    	handle /auth/* {
    		reverse_proxy telegram-bot:8090
    	}

    	@admin_token_login {
    		path /
    		query t=*
    	}
    	handle @admin_token_login {
    		reverse_proxy telegram-bot:8090
    	}

    	handle /api/* {
    		@admin_public_branding {
    			method GET HEAD
    			path /api/branding /api/branding/logo
    		}
    		handle @admin_public_branding {
    			reverse_proxy gateway:3220 {
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    		@admin_api_sse_bearer {
    			header_regexp Authorization (?i)^Bearer\s+\S+
    			path /api/host/events /api/chat
    		}
    		handle @admin_api_sse_bearer {
    			reverse_proxy gateway:3220 {
    				flush_interval -1
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    		@api_bearer {
    			header_regexp Authorization (?i)^Bearer\s+\S+
    		}
    		handle @api_bearer {
    			reverse_proxy gateway:3220 {
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    		@admin_api_sse {
    			path /api/host/events /api/chat
    		}
    		handle @admin_api_sse {
    			forward_auth telegram-bot:8090 {
    				uri /auth-check
    			}
    			reverse_proxy gateway:3220 {
    				flush_interval -1
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    		handle {
    			forward_auth telegram-bot:8090 {
    				uri /auth-check
    			}
    			reverse_proxy gateway:3220 {
    				transport http {
    					keepalive 60s
    				}
    			}
    		}
    	}

    	handle {
    		forward_auth telegram-bot:8090 {
    			uri /auth-check
    		}
    		reverse_proxy gateway:3220 {
    			transport http {
    				keepalive 60s
    			}
    		}
    	}
    }
  CADDY

  litestream_yml = <<-YAML
    dbs:
      - path: /data/omos-home/.fx/instances/company.fossil
        meta-path: /tmp/litestream-meta/company
        replicas:
          - type: s3
            bucket: $${LITESTREAM_S3_BUCKET}
            path: omos/instances/company.fossil
            endpoint: $${LITESTREAM_S3_ENDPOINT}
            region: $${LITESTREAM_S3_REGION}
            force-path-style: true
            sync-interval: 5s
            retention: 168h
            snapshot-interval: 6h
      - path: /data/omos-home/.fx/instances/personal.fossil
        meta-path: /tmp/litestream-meta/personal
        replicas:
          - type: s3
            bucket: $${LITESTREAM_S3_BUCKET}
            path: omos/instances/personal.fossil
            endpoint: $${LITESTREAM_S3_ENDPOINT}
            region: $${LITESTREAM_S3_REGION}
            force-path-style: true
            sync-interval: 5s
            retention: 168h
            snapshot-interval: 6h
  YAML

  autoscaler_active = var.autoscaler.enabled && var.autoscaler.provider != "none"

  autoscaler_nodes_arg = var.autoscaler.provider == "gcp" ? (
    "--nodes=${var.autoscaler.min_workers}:${var.autoscaler.max_workers}:https://www.googleapis.com/compute/v1/projects/${var.autoscaler.gcp_project}/zones/${var.autoscaler.gcp_zone}/instanceGroups/${var.autoscaler.gcp_mig_name}"
    ) : (
    "--nodes=${var.autoscaler.min_workers}:${var.autoscaler.max_workers}:${var.autoscaler.hetzner_server_type}:${var.autoscaler.hetzner_location}:${var.autoscaler.hetzner_node_group}"
  )

  sandbox_tiers = {
    private = {
      name          = "omos-worker-private"
      pool_name     = "omos-worker-private-pool"
      container     = "worker"
      replicas      = var.warm_pool_replicas.private
      read_only     = false
      cpu_req       = "250m"
      mem_req       = "512Mi"
      cpu_lim       = "2000m"
      mem_lim       = "2Gi"
      workspace_vol = "actor-workspace"
      workspace_lim = "4Gi"
      env = [
        { name = "OMOS_TRUST_TIER", value = "private" },
        { name = "OMOS_NETPOL_GATE", value = "1" },
        { name = "OMOS_MAX_ACTOR_STEPS", value = "0" },
        { name = "OMOS_MAX_AGENT_STEPS", value = "0" },
        { name = "OMOS_WORKSPACE", value = "/workspace" },
        { name = "HOME", value = "/workspace/home" },
        { name = "OMOS_GATEWAY_URL", value = "http://gateway.${var.namespace_system}.svc.cluster.local:3220" },
        { name = "NEO_MCP_URL", value = "http://neo.${var.namespace_system}.svc.cluster.local:9010/mcp" },
      ]
    }
    shared = {
      name          = "omos-worker-shared"
      pool_name     = "omos-worker-shared-pool"
      container     = "worker"
      replicas      = var.warm_pool_replicas.shared
      read_only     = false
      cpu_req       = "250m"
      mem_req       = "512Mi"
      cpu_lim       = "2000m"
      mem_lim       = "2Gi"
      workspace_vol = "shared-workspace"
      workspace_lim = "2Gi"
      env = [
        { name = "OMOS_TRUST_TIER", value = "shared" },
        { name = "OMOS_NETPOL_GATE", value = "1" },
        { name = "OMOS_MAX_ACTOR_STEPS", value = "0" },
        { name = "OMOS_MAX_AGENT_STEPS", value = "0" },
        { name = "OMOS_WORKSPACE", value = "/workspace" },
        { name = "HOME", value = "/workspace/home" },
        { name = "OMOS_GATEWAY_URL", value = "http://gateway.${var.namespace_system}.svc.cluster.local:3220" },
      ]
    }
    untrusted = {
      name          = "omos-reader-untrusted"
      pool_name     = "omos-reader-untrusted-pool"
      container     = "reader"
      replicas      = var.warm_pool_replicas.untrusted
      read_only     = true
      cpu_req       = "100m"
      mem_req       = "256Mi"
      cpu_lim       = "1000m"
      mem_lim       = "1Gi"
      workspace_vol = ""
      workspace_lim = ""
      env = [
        { name = "OMOS_TRUST_TIER", value = "untrusted" },
        { name = "OMOS_NETPOL_GATE", value = "1" },
        { name = "OMOS_READER_ONLY", value = "1" },
        { name = "OMOS_MAX_ACTOR_STEPS", value = "0" },
        { name = "OMOS_MAX_AGENT_STEPS", value = "0" },
        { name = "HOME", value = "/tmp" },
      ]
    }
  }
}

###############################################################################
# 1. Namespaces & PriorityClasses
###############################################################################

resource "kubernetes_namespace_v1" "system" {
  metadata {
    name = var.namespace_system
    labels = merge(local.common_labels, {
      "kubernetes.io/metadata.name"        = var.namespace_system
      "omos.io/plane"                      = "control-plane"
      "pod-security.kubernetes.io/audit"   = "baseline"
      "pod-security.kubernetes.io/warn"    = "baseline"
      "pod-security.kubernetes.io/enforce" = "privileged"
    })
  }
}

resource "kubernetes_namespace_v1" "sandboxes" {
  metadata {
    name = var.namespace_sandboxes
    labels = merge(local.common_labels, {
      "kubernetes.io/metadata.name"                = var.namespace_sandboxes
      "omos.io/plane"                              = "sandbox"
      "pod-security.kubernetes.io/enforce"         = "restricted"
      "pod-security.kubernetes.io/enforce-version" = "latest"
      "pod-security.kubernetes.io/audit"           = "restricted"
      "pod-security.kubernetes.io/warn"            = "restricted"
    })
  }
}

resource "kubernetes_priority_class_v1" "control_plane" {
  metadata {
    name = "omos-control-plane-critical"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "control-plane"
    })
  }
  value             = 1000000
  global_default    = false
  preemption_policy = "PreemptLowerPriority"
  description       = "Guarantees Control Plane pods (gateway, caddy, auth, vault) can never be starved by queued sandbox pods."
}

resource "kubernetes_priority_class_v1" "sandbox_workload" {
  metadata {
    name = "omos-sandbox-workload"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "sandbox"
    })
  }
  value             = 100000
  global_default    = false
  preemption_policy = "PreemptLowerPriority"
  description       = "Priority tier for per-actor Agent Sandbox workloads, strictly below Control Plane pods."
}

###############################################################################
# 2. Optional Portable CSI StorageClass (WaitForFirstConsumer + Retain)
###############################################################################

resource "kubernetes_storage_class_v1" "csi" {
  count = var.create_storage_class ? 1 : 0

  metadata {
    name = var.storage_class_name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "storage"
      "omos.io/storage-provider"    = var.storage_csi_provider
    })
  }

  storage_provisioner    = var.storage_csi_provider == "gcp" ? "pd.csi.storage.gke.io" : "csi.hetzner.cloud"
  reclaim_policy         = "Retain"
  volume_binding_mode    = "WaitForFirstConsumer"
  allow_volume_expansion = true

  parameters = var.storage_csi_provider == "gcp" ? {
    type               = "pd-balanced"
    "replication-type" = "none"
    } : {
    fsType = "ext4"
  }
}

###############################################################################
# 3. Kubernetes Secrets (zero hardcoded secrets)
###############################################################################

resource "kubernetes_secret_v1" "gateway" {
  metadata {
    name      = "omos-gateway-secret"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels    = local.common_labels
  }
  type = "Opaque"
  data = {
    OMOS_GATEWAY_TOKEN  = var.gateway_token
    PUBLIC_HOST         = var.public_host
    ADMIN_HOST          = local.admin_host
    OMOS_ASSISTANT_NAME = local.branding.assistant_name
  }
}

resource "kubernetes_secret_v1" "llm" {
  metadata {
    name      = "omos-llm-secrets"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels    = local.common_labels
  }
  type = "Opaque"
  data = var.llm_secrets
}

resource "kubernetes_secret_v1" "vault" {
  metadata {
    name      = "omos-vault-secret"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels    = local.common_labels
  }
  type = "Opaque"
  data = {
    VAULT_MASTER_KEY         = var.vault_master_key
    VAULT_BROKER_TOKEN       = var.vault_broker_token
    VAULT_SMS_WEBHOOK_SECRET = var.vault_sms_webhook_secret
    OPENBAO_ADDR             = var.openbao_addr
    OPENBAO_TOKEN            = var.openbao_token
  }
}

resource "kubernetes_secret_v1" "telegram" {
  count = local.telegram_enabled ? 1 : 0

  metadata {
    name      = "omos-telegram-secret"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels    = local.common_labels
  }
  type = "Opaque"
  data = {
    TELEGRAM_BOT_TOKEN       = local.telegram_bot_token
    TELEGRAM_ALLOWED_USER_ID = local.telegram_allowed_user_id
    OPENCODE_PASSWORD        = var.opencode_password
  }
}

resource "kubernetes_secret_v1" "whatsapp" {
  count = local.whatsapp_enabled ? 1 : 0

  metadata {
    name      = "omos-whatsapp-secret"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels    = local.common_labels
  }
  type = "Opaque"
  data = local.whatsapp_secret_data
}

resource "kubernetes_secret_v1" "litestream" {
  metadata {
    name      = "omos-litestream-secret"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels    = local.common_labels
  }
  type = "Opaque"
  data = {
    LITESTREAM_S3_BUCKET         = var.litestream.bucket != null ? var.litestream.bucket : ""
    LITESTREAM_S3_ENDPOINT       = var.litestream.endpoint != null ? var.litestream.endpoint : ""
    LITESTREAM_S3_REGION         = (var.litestream.region != null && var.litestream.region != "") ? var.litestream.region : "us-east-1"
    LITESTREAM_ACCESS_KEY_ID     = var.litestream.access_key_id != null ? var.litestream.access_key_id : ""
    LITESTREAM_SECRET_ACCESS_KEY = var.litestream.secret_access_key != null ? var.litestream.secret_access_key : ""
  }
}

###############################################################################
# 4. Least-Privilege RBAC for Gateway Sandbox Dispatcher
###############################################################################

resource "kubernetes_service_account_v1" "gateway" {
  metadata {
    name      = "omos-gateway"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "gateway"
      "app.kubernetes.io/component" = "control-plane"
    })
  }
  automount_service_account_token = true
}

resource "kubernetes_role_v1" "gateway_sandbox_manager" {
  metadata {
    name      = "omos-gateway-sandbox-manager"
    namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "gateway"
      "app.kubernetes.io/component" = "rbac"
    })
  }

  rule {
    api_groups = ["extensions.agents.x-k8s.io"]
    resources  = ["sandboxclaims"]
    verbs      = ["get", "list", "watch", "create", "patch", "delete"]
  }

  rule {
    api_groups = ["agents.x-k8s.io"]
    resources  = ["sandboxes"]
    verbs      = ["get", "list", "watch", "create", "patch", "delete"]
  }

  rule {
    api_groups = ["apps"]
    resources  = ["statefulsets", "statefulsets/scale"]
    verbs      = ["get", "list", "watch", "create", "patch", "delete"]
  }

  rule {
    api_groups = [""]
    resources  = ["pods", "persistentvolumeclaims", "services"]
    verbs      = ["get", "list", "watch", "create", "patch", "delete"]
  }

  rule {
    api_groups = ["networking.k8s.io"]
    resources  = ["networkpolicies"]
    verbs      = ["get", "list", "watch", "create", "patch", "delete"]
  }
}

resource "kubernetes_role_binding_v1" "gateway_sandbox_manager" {
  metadata {
    name      = "omos-gateway-sandbox-manager"
    namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "gateway"
      "app.kubernetes.io/component" = "rbac"
    })
  }

  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "Role"
    name      = kubernetes_role_v1.gateway_sandbox_manager.metadata[0].name
  }

  subject {
    kind      = "ServiceAccount"
    name      = kubernetes_service_account_v1.gateway.metadata[0].name
    namespace = kubernetes_namespace_v1.system.metadata[0].name
  }
}

###############################################################################
# 5. Control Plane ConfigMaps & Workloads
###############################################################################

resource "kubernetes_config_map_v1" "branding_defaults" {
  metadata {
    name      = "omos-branding-defaults"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "branding"
      "app.kubernetes.io/component" = "control-plane"
    })
  }

  data = {
    OMOS_COMPANY_NAME           = local.branding.company_name
    OMOS_ASSISTANT_NAME         = local.branding.assistant_name
    OMOS_BRAND_TAGLINE          = local.branding.tagline
    OMOS_BRAND_LOGO_URL         = local.branding.logo_url
    OMOS_BRAND_FAVICON_URL      = local.branding.favicon_url
    OMOS_BRAND_ACCENT           = local.branding.accent_color
    OMOS_BRAND_SURFACE          = local.branding.surface_color
    OMOS_BRAND_WELCOME_HEADLINE = local.branding.welcome_headline
    OMOS_BRAND_WELCOME_SUBTEXT  = local.branding.welcome_subtext
    OMOS_BRAND_CHANNEL_GREETING = local.branding.channel_greeting
    OMOS_BRAND_SUPPORT_EMAIL    = local.branding.support_email
  }
}

resource "kubernetes_config_map_v1" "channels_config" {
  metadata {
    name      = "omos-channels-config"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "channels"
      "app.kubernetes.io/component" = "control-plane"
    })
  }

  data = {
    OMOS_TELEGRAM_ENABLED            = local.telegram_enabled ? "1" : "0"
    OMOS_TELEGRAM_BOT_USERNAME       = local.telegram_bot_username
    OMOS_TELEGRAM_GROUP_TRUST_MODE   = local.telegram_group_trust_mode
    OMOS_TELEGRAM_PROACTIVE_CHECKINS = local.telegram_proactive_checkins ? "1" : "0"
    OMOS_WHATSAPP_ENABLED            = local.whatsapp_enabled ? "1" : "0"
    OMOS_WHATSAPP_PROVIDER           = local.whatsapp_provider
    OMOS_WHATSAPP_DISPLAY_NUMBER     = local.whatsapp_display_number
    OMOS_WHATSAPP_WEBHOOK_URL        = local.whatsapp_webhook_url
    OMOS_WHATSAPP_PROACTIVE_CHECKINS = local.whatsapp_proactive_checkins ? "1" : "0"
  }
}

resource "kubernetes_config_map_v1" "litestream" {
  metadata {
    name      = "litestream-config"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "litestream"
      "app.kubernetes.io/component" = "backup"
    })
  }

  data = {
    "litestream.yml" = local.litestream_yml
  }
}

resource "kubernetes_config_map_v1" "caddy" {
  metadata {
    name      = "caddy-config"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "caddy"
      "app.kubernetes.io/component" = "edge"
    })
  }

  data = {
    Caddyfile = local.caddyfile
  }
}

resource "kubernetes_service_v1" "gateway" {
  metadata {
    name      = "gateway"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "gateway"
      "app.kubernetes.io/component" = "control-plane"
    })
  }

  spec {
    type = "ClusterIP"
    selector = {
      "app.kubernetes.io/name" = "gateway"
    }
    port {
      name        = "http"
      port        = 3220
      target_port = "http"
      protocol    = "TCP"
    }
  }
}

resource "kubernetes_stateful_set_v1" "gateway" {
  metadata {
    name      = "gateway"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "gateway"
      "app.kubernetes.io/component" = "control-plane"
    })
  }

  spec {
    service_name = kubernetes_service_v1.gateway.metadata[0].name
    replicas     = 1

    selector {
      match_labels = {
        "app.kubernetes.io/name" = "gateway"
      }
    }

    template {
      metadata {
        labels = merge(local.common_labels, {
          "app.kubernetes.io/name"      = "gateway"
          "app.kubernetes.io/component" = "control-plane"
        })
      }

      spec {
        priority_class_name              = kubernetes_priority_class_v1.control_plane.metadata[0].name
        service_account_name             = kubernetes_service_account_v1.gateway.metadata[0].name
        automount_service_account_token  = true
        termination_grace_period_seconds = 30

        security_context {
          run_as_non_root = true
          run_as_user     = 1000
          run_as_group    = 1000
          fs_group        = 1000
          seccomp_profile {
            type = "RuntimeDefault"
          }
        }

        init_container {
          name              = "litestream-restore"
          image             = var.images.litestream
          image_pull_policy = "IfNotPresent"
          command           = ["/bin/sh", "-ec"]
          args = [<<-SH
            mkdir -p /data/workspace/omos /data/omos-home/.fx/instances /tmp/litestream-meta
            if [ -n "$${LITESTREAM_S3_BUCKET:-}" ]; then
              litestream restore -config /etc/litestream/litestream.yml -if-replica-exists -if-db-not-exists /data/omos-home/.fx/instances/company.fossil
              litestream restore -config /etc/litestream/litestream.yml -if-replica-exists -if-db-not-exists /data/omos-home/.fx/instances/personal.fossil
            else
              echo "LITESTREAM_S3_BUCKET not set; skipping automatic restore."
            fi
            chmod g-s /data/omos-home/.fx 2>/dev/null || true
            chmod 0700 /data/omos-home/.fx 2>/dev/null || true
            chmod g-s /data/omos-home/.fx/instances 2>/dev/null || true
            chmod 0700 /data/omos-home/.fx/instances 2>/dev/null || true
            [ -f /data/omos-home/.fx/settings.json ] && chmod 0600 /data/omos-home/.fx/settings.json 2>/dev/null || true
            [ -f /data/omos-home/.fx/settings.lock ] && chmod 0600 /data/omos-home/.fx/settings.lock 2>/dev/null || true
            for fx_root in /data/omos-home/.fx /data/omos-home/actors/*/.fx; do
              if [ -d "$fx_root" ]; then
                parent_dir="$(dirname "$fx_root")"
                if [ "$parent_dir" != "/data/omos-home" ] && [ -d "$parent_dir" ]; then
                  chmod g-s "$parent_dir" 2>/dev/null || true
                  chmod 0700 "$parent_dir" 2>/dev/null || true
                fi
                find "$fx_root" -type d -exec chmod g-s {} + 2>/dev/null || true
                find "$fx_root" -type d -exec chmod 0700 {} + 2>/dev/null || true
                find "$fx_root" -type f -exec chmod 0600 {} + 2>/dev/null || true
              fi
            done
          SH
          ]

          env_from {
            secret_ref {
              name     = kubernetes_secret_v1.litestream.metadata[0].name
              optional = true
            }
          }

          security_context {
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities {
              drop = ["ALL"]
            }
          }

          resources {
            requests = {
              cpu    = "50m"
              memory = "64Mi"
            }
            limits = {
              cpu    = "250m"
              memory = "256Mi"
            }
          }

          volume_mount {
            name       = "omos-workspace"
            mount_path = "/data/workspace"
          }
          volume_mount {
            name       = "omos-home"
            mount_path = "/data/omos-home"
          }
          volume_mount {
            name       = "litestream-config"
            mount_path = "/etc/litestream/litestream.yml"
            sub_path   = "litestream.yml"
            read_only  = true
          }
          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        container {
          name              = "gateway"
          image             = var.images.gateway
          image_pull_policy = var.image_pull_policy

          port {
            name           = "http"
            container_port = 3220
            protocol       = "TCP"
          }

          env {
            name  = "NODE_OPTIONS"
            value = "--max-old-space-size=2048"
          }
          env {
            name  = "NODE_EXTRA_CA_CERTS"
            value = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"
          }
          env {
            name  = "OMOS_RUNNER_MODE"
            value = "k8s-sandbox"
          }
          env {
            name  = "OMOS_SANDBOX_NAMESPACE"
            value = var.namespace_sandboxes
          }
          env {
            name  = "OMOS_SURFACES_NAMESPACE"
            value = var.namespace_sandboxes
          }
          env {
            name  = "OMOS_SURFACE_NAMESPACE"
            value = var.namespace_sandboxes
          }
          env {
            name  = "OMOS_SURFACE_STORAGE_CLASS"
            value = var.storage_class_name
          }
          env {
            name  = "OMOS_SURFACE_STORAGE_SIZE"
            value = "${var.surface_storage_size_gb}Gi"
          }
          env {
            name  = "OMOS_SURFACE_IDLE_TIMEOUT_MINUTES"
            value = tostring(var.idle_sleep_minutes)
          }
          env {
            name  = "OMOS_MAX_ACTOR_STEPS"
            value = "0"
          }
          env {
            name  = "OMOS_MAX_AGENT_STEPS"
            value = "0"
          }
          env {
            name  = "OMOS_WORKSPACE"
            value = "/data/workspace"
          }
          env {
            name  = "HOME"
            value = "/data/omos-home"
          }
          env {
            name  = "OMOS_CONTRACT_REVIEW"
            value = local.models.contract_review_enabled ? "1" : "0"
          }
          env {
            name  = "FX_CONTRACT_REVIEW"
            value = local.models.contract_review_enabled ? "1" : "0"
          }
          env {
            name  = "OMOS_TRUNK_CONTRACT_REVIEW"
            value = local.models.contract_review_enabled ? "1" : "0"
          }
          env {
            name  = "OMOS_MAX_BRANCH_RUNNERS"
            value = "12"
          }
          dynamic "env" {
            for_each = local.models_env
            content {
              name  = env.value.name
              value = env.value.value
            }
          }
          dynamic "env" {
            for_each = local.classifier_env
            content {
              name  = env.value.name
              value = env.value.value
            }
          }
          env {
            name  = "OMOS_BROWSER_ALLOW_LOCAL_FALLBACK"
            value = "0"
          }
          env {
            name  = "OMOS_DISABLE_OWNER_WORKSPACE_ACCESS"
            value = "1"
          }
          env {
            name  = "OMOS_EAGER_SANDBOX_MINT"
            value = "0"
          }
          env {
            name  = "OMOS_MAX_CLIENT_VIEWS"
            value = "10000"
          }
          env {
            name  = "OMOS_ACTOR_BROWSER_ORIGIN_TEMPLATE"
            value = "http://neo-{actorId}.${var.namespace_sandboxes}.svc.cluster.local:6080"
          }
          env {
            name  = "AUTH_REVOKE_WEBHOOK_URL"
            value = "http://telegram-bot:8090/internal/actor-revoked"
          }
          env {
            name  = "VAULT_BROKER_URL"
            value = "http://vault-broker:3230"
          }
          env {
            name  = "OMOS_ADMIN_HOST"
            value = local.admin_host
          }
          env {
            name  = "OMOS_GATEWAY_PUBLIC_ORIGIN"
            value = "https://${var.public_host}"
          }
          env {
            name  = "OMOS_UI_PUBLIC_ORIGIN"
            value = "https://${var.public_host}"
          }
          env {
            name = "PUBLIC_HOST"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.gateway.metadata[0].name
                key  = "PUBLIC_HOST"
              }
            }
          }
          env {
            name = "OMOS_ASSISTANT_NAME"
            value_from {
              secret_key_ref {
                name     = kubernetes_secret_v1.gateway.metadata[0].name
                key      = "OMOS_ASSISTANT_NAME"
                optional = true
              }
            }
          }
          env {
            name = "OMOS_GATEWAY_TOKEN"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.gateway.metadata[0].name
                key  = "OMOS_GATEWAY_TOKEN"
              }
            }
          }
          env {
            name = "VAULT_BROKER_TOKEN"
            value_from {
              secret_key_ref {
                name     = kubernetes_secret_v1.vault.metadata[0].name
                key      = "VAULT_BROKER_TOKEN"
                optional = true
              }
            }
          }

          env_from {
            config_map_ref {
              name = kubernetes_config_map_v1.branding_defaults.metadata[0].name
            }
          }

          env_from {
            config_map_ref {
              name = kubernetes_config_map_v1.channels_config.metadata[0].name
            }
          }

          env_from {
            secret_ref {
              name     = kubernetes_secret_v1.llm.metadata[0].name
              optional = true
            }
          }

          security_context {
            allow_privilege_escalation = false
            capabilities {
              drop = ["ALL"]
            }
          }

          readiness_probe {
            http_get {
              path = "/api/host/health"
              port = "http"
            }
            initial_delay_seconds = 5
            period_seconds        = 10
            timeout_seconds       = 3
            failure_threshold     = 3
          }

          liveness_probe {
            http_get {
              path = "/api/host/health"
              port = "http"
            }
            initial_delay_seconds = 15
            period_seconds        = 20
            timeout_seconds       = 5
            failure_threshold     = 3
          }

          resources {
            requests = {
              cpu    = "500m"
              memory = "512Mi"
            }
            limits = {
              cpu    = "2000m"
              memory = "4Gi"
            }
          }

          volume_mount {
            name       = "omos-workspace"
            mount_path = "/data/workspace"
          }
          volume_mount {
            name       = "omos-home"
            mount_path = "/data/omos-home"
          }
          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        container {
          name              = "litestream"
          image             = var.images.litestream
          image_pull_policy = "IfNotPresent"
          command           = ["/bin/sh", "-ec"]
          args = [<<-SH
            if [ -z "$${LITESTREAM_S3_BUCKET:-}" ]; then
              echo "LITESTREAM_S3_BUCKET not set; Litestream sidecar idle."
              exec sleep infinity
            fi

            BASE_CFG="/etc/litestream/litestream.yml"
            RUNTIME_CFG="/tmp/litestream-runtime.yml"
            mkdir -p /tmp/litestream-meta

            list_actor_dbs() {
              for db in /data/omos-home/actors/*/.fx/instances/personal.fossil; do
                [ -f "$db" ] || continue
                printf '%s\n' "$db"
              done | LC_ALL=C sort
            }

            build_cfg() {
              tmp_cfg="$${RUNTIME_CFG}.tmp"
              cat "$BASE_CFG" > "$tmp_cfg"
              printf '\n' >> "$tmp_cfg"
              list_actor_dbs | while IFS= read -r db; do
                [ -n "$db" ] || continue
                actor_id="$${db#/data/omos-home/actors/}"
                actor_id="$${actor_id%%/*}"
                case "$actor_id" in
                  ""|*[!A-Za-z0-9._-]*) continue ;;
                esac
                printf '  - path: %s\n' "$db" >> "$tmp_cfg"
                printf '    meta-path: /tmp/litestream-meta/actor-%s\n' "$actor_id" >> "$tmp_cfg"
                printf '    replicas:\n' >> "$tmp_cfg"
                printf '      - type: s3\n' >> "$tmp_cfg"
                printf '        bucket: $${LITESTREAM_S3_BUCKET}\n' >> "$tmp_cfg"
                printf '        path: omos/actors/%s/personal.fossil\n' "$actor_id" >> "$tmp_cfg"
                printf '        endpoint: $${LITESTREAM_S3_ENDPOINT}\n' >> "$tmp_cfg"
                printf '        region: $${LITESTREAM_S3_REGION}\n' >> "$tmp_cfg"
                printf '        force-path-style: true\n' >> "$tmp_cfg"
                printf '        sync-interval: 5s\n' >> "$tmp_cfg"
                printf '        retention: 168h\n' >> "$tmp_cfg"
                printf '        snapshot-interval: 6h\n' >> "$tmp_cfg"
              done
              mv "$tmp_cfg" "$RUNTIME_CFG"
            }

            LS_PID=""
            SLEEP_PID=""
            STOPPING=0

            cleanup() {
              STOPPING=1
              if [ -n "$SLEEP_PID" ]; then
                kill "$SLEEP_PID" 2>/dev/null || true
              fi
              if [ -n "$LS_PID" ]; then
                kill -TERM "$LS_PID" 2>/dev/null || true
                wait "$LS_PID" 2>/dev/null || true
              fi
              exit 0
            }
            trap cleanup TERM INT

            cur_fp="$(list_actor_dbs)"
            build_cfg
            litestream replicate -config "$RUNTIME_CFG" &
            LS_PID=$!

            while [ "$STOPPING" -eq 0 ]; do
              sleep 30 &
              SLEEP_PID=$!
              wait "$SLEEP_PID" 2>/dev/null || true
              SLEEP_PID=""
              [ "$STOPPING" -eq 0 ] || break
              if ! kill -0 "$LS_PID" 2>/dev/null; then
                wait "$LS_PID" || exit $?
                exit 1
              fi
              next_fp="$(list_actor_dbs)"
              if [ "$next_fp" != "$cur_fp" ]; then
                echo "Detected actor Fossil inventory change; reloading Litestream."
                kill -TERM "$LS_PID" 2>/dev/null || true
                wait "$LS_PID" 2>/dev/null || true
                cur_fp="$next_fp"
                build_cfg
                litestream replicate -config "$RUNTIME_CFG" &
                LS_PID=$!
              fi
            done
          SH
          ]

          env_from {
            secret_ref {
              name     = kubernetes_secret_v1.litestream.metadata[0].name
              optional = true
            }
          }

          security_context {
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities {
              drop = ["ALL"]
            }
          }

          resources {
            requests = {
              cpu    = "50m"
              memory = "64Mi"
            }
            limits = {
              cpu    = "250m"
              memory = "256Mi"
            }
          }

          volume_mount {
            name       = "omos-workspace"
            mount_path = "/data/workspace"
          }
          volume_mount {
            name       = "omos-home"
            mount_path = "/data/omos-home"
          }
          volume_mount {
            name       = "litestream-config"
            mount_path = "/etc/litestream/litestream.yml"
            sub_path   = "litestream.yml"
            read_only  = true
          }
          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        volume {
          name = "litestream-config"
          config_map {
            name = kubernetes_config_map_v1.litestream.metadata[0].name
          }
        }

        volume {
          name = "tmp"
          empty_dir {
            size_limit = "2Gi"
          }
        }
      }
    }

    volume_claim_template {
      metadata {
        name = "omos-workspace"
      }
      spec {
        access_modes = ["ReadWriteOnce"]
        resources {
          requests = {
            storage = "20Gi"
          }
        }
      }
    }

    volume_claim_template {
      metadata {
        name = "omos-home"
      }
      spec {
        access_modes = ["ReadWriteOnce"]
        resources {
          requests = {
            storage = "10Gi"
          }
        }
      }
    }
  }
}

resource "kubernetes_service_v1" "caddy" {
  metadata {
    name      = "caddy"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "caddy"
      "app.kubernetes.io/component" = "edge"
    })
  }

  spec {
    type = "LoadBalancer"
    selector = {
      "app.kubernetes.io/name" = "caddy"
    }
    port {
      name        = "http"
      port        = 80
      target_port = "http"
      protocol    = "TCP"
    }
    port {
      name        = "https"
      port        = 443
      target_port = "https"
      protocol    = "TCP"
    }
  }
}

resource "kubernetes_persistent_volume_claim_v1" "caddy_data" {
  wait_until_bound = false

  metadata {
    name      = "caddy-data"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "caddy"
      "app.kubernetes.io/component" = "edge"
    })
  }

  spec {
    access_modes = ["ReadWriteOnce"]
    resources {
      requests = {
        storage = "1Gi"
      }
    }
  }
}

resource "kubernetes_deployment_v1" "caddy" {
  metadata {
    name      = "caddy"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "caddy"
      "app.kubernetes.io/component" = "edge"
    })
  }

  spec {
    replicas = 1
    strategy {
      type = "Recreate"
    }

    selector {
      match_labels = {
        "app.kubernetes.io/name" = "caddy"
      }
    }

    template {
      metadata {
        labels = merge(local.common_labels, {
          "app.kubernetes.io/name"      = "caddy"
          "app.kubernetes.io/component" = "edge"
        })
      }

      spec {
        priority_class_name              = kubernetes_priority_class_v1.control_plane.metadata[0].name
        automount_service_account_token  = false
        termination_grace_period_seconds = 20

        security_context {
          seccomp_profile {
            type = "RuntimeDefault"
          }
        }

        container {
          name              = "caddy"
          image             = var.images.caddy
          image_pull_policy = "IfNotPresent"

          port {
            name           = "http"
            container_port = 80
            protocol       = "TCP"
          }
          port {
            name           = "https"
            container_port = 443
            protocol       = "TCP"
          }

          env {
            name = "PUBLIC_HOST"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.gateway.metadata[0].name
                key  = "PUBLIC_HOST"
              }
            }
          }
          env {
            name  = "ADMIN_HOST"
            value = local.admin_host
          }

          security_context {
            allow_privilege_escalation = false
            capabilities {
              drop = ["ALL"]
              add  = ["NET_BIND_SERVICE"]
            }
          }

          readiness_probe {
            tcp_socket {
              port = "http"
            }
            initial_delay_seconds = 3
            period_seconds        = 10
          }

          liveness_probe {
            tcp_socket {
              port = "http"
            }
            initial_delay_seconds = 10
            period_seconds        = 20
          }

          resources {
            requests = {
              cpu    = "100m"
              memory = "128Mi"
            }
            limits = {
              cpu    = "1500m"
              memory = "1Gi"
            }
          }

          volume_mount {
            name       = "caddy-config"
            mount_path = "/etc/caddy/Caddyfile"
            sub_path   = "Caddyfile"
            read_only  = true
          }
          volume_mount {
            name       = "caddy-data"
            mount_path = "/data"
          }
          volume_mount {
            name       = "caddy-state"
            mount_path = "/config"
          }
        }

        volume {
          name = "caddy-config"
          config_map {
            name = kubernetes_config_map_v1.caddy.metadata[0].name
          }
        }
        volume {
          name = "caddy-data"
          persistent_volume_claim {
            claim_name = kubernetes_persistent_volume_claim_v1.caddy_data.metadata[0].name
          }
        }
        volume {
          name = "caddy-state"
          empty_dir {
            size_limit = "64Mi"
          }
        }
      }
    }
  }
}

resource "kubernetes_pod_disruption_budget_v1" "caddy" {
  metadata {
    name      = "caddy-pdb"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "caddy"
      "app.kubernetes.io/component" = "edge"
    })
  }

  spec {
    min_available = "1"
    selector {
      match_labels = {
        "app.kubernetes.io/name" = "caddy"
      }
    }
  }
}

resource "kubernetes_persistent_volume_claim_v1" "telegram_state" {
  count            = local.telegram_enabled ? 1 : 0
  wait_until_bound = false

  metadata {
    name      = "telegram-bot-state"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "telegram-bot"
      "app.kubernetes.io/component" = "adapter"
    })
  }

  spec {
    access_modes = ["ReadWriteOnce"]
    resources {
      requests = {
        storage = "1Gi"
      }
    }
  }
}

resource "kubernetes_service_v1" "telegram_bot" {
  count = local.telegram_enabled ? 1 : 0

  metadata {
    name      = "telegram-bot"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "telegram-bot"
      "app.kubernetes.io/component" = "adapter"
    })
  }

  spec {
    type = "ClusterIP"
    selector = {
      "app.kubernetes.io/name" = "telegram-bot"
    }
    port {
      name        = "http"
      port        = 8090
      target_port = "http"
      protocol    = "TCP"
    }
  }
}

resource "kubernetes_deployment_v1" "telegram_bot" {
  count = local.telegram_enabled ? 1 : 0

  metadata {
    name      = "telegram-bot"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "telegram-bot"
      "app.kubernetes.io/component" = "adapter"
    })
  }

  spec {
    replicas = 1
    strategy {
      type = "Recreate"
    }

    selector {
      match_labels = {
        "app.kubernetes.io/name" = "telegram-bot"
      }
    }

    template {
      metadata {
        labels = merge(local.common_labels, {
          "app.kubernetes.io/name"      = "telegram-bot"
          "app.kubernetes.io/component" = "adapter"
        })
      }

      spec {
        priority_class_name              = kubernetes_priority_class_v1.control_plane.metadata[0].name
        automount_service_account_token  = false
        termination_grace_period_seconds = 15

        security_context {
          run_as_non_root = true
          run_as_user     = 1000
          run_as_group    = 1000
          fs_group        = 1000
          seccomp_profile {
            type = "RuntimeDefault"
          }
        }

        container {
          name              = "telegram-bot"
          image             = var.images.telegram_bot
          image_pull_policy = var.image_pull_policy

          port {
            name           = "http"
            container_port = 8090
            protocol       = "TCP"
          }

          env {
            name  = "NODE_OPTIONS"
            value = "--dns-result-order=ipv4first"
          }
          env {
            name  = "OMOS_GATEWAY_URL"
            value = "http://gateway:3220"
          }
          env {
            name  = "VAULT_BROKER_URL"
            value = "http://vault-broker:3230"
          }
          env {
            name  = "STATE_DIR"
            value = "/data/telegram-bot"
          }
          env {
            name  = "OMOS_ACTOR_VERIFY_CACHE_MS"
            value = "5000"
          }
          env {
            name  = "OMOS_FLEET_MULTI_ACTOR"
            value = "1"
          }
          env {
            name  = "ADMIN_HOST"
            value = local.admin_host
          }
          env {
            name  = "OPENCODE_PUBLIC_URL"
            value = "https://${var.public_host}"
          }
          env {
            name = "PUBLIC_HOST"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.gateway.metadata[0].name
                key  = "PUBLIC_HOST"
              }
            }
          }
          env {
            name = "OMOS_ASSISTANT_NAME"
            value_from {
              secret_key_ref {
                name     = kubernetes_secret_v1.gateway.metadata[0].name
                key      = "OMOS_ASSISTANT_NAME"
                optional = true
              }
            }
          }
          env {
            name = "OMOS_GATEWAY_TOKEN"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.gateway.metadata[0].name
                key  = "OMOS_GATEWAY_TOKEN"
              }
            }
          }
          env {
            name = "TELEGRAM_BOT_TOKEN"
            value_from {
              secret_key_ref {
                name     = kubernetes_secret_v1.telegram[0].metadata[0].name
                key      = "TELEGRAM_BOT_TOKEN"
                optional = true
              }
            }
          }
          env {
            name = "TELEGRAM_ALLOWED_USER_ID"
            value_from {
              secret_key_ref {
                name     = kubernetes_secret_v1.telegram[0].metadata[0].name
                key      = "TELEGRAM_ALLOWED_USER_ID"
                optional = true
              }
            }
          }
          env {
            name = "OPENCODE_PASSWORD"
            value_from {
              secret_key_ref {
                name     = kubernetes_secret_v1.telegram[0].metadata[0].name
                key      = "OPENCODE_PASSWORD"
                optional = true
              }
            }
          }
          env {
            name = "VAULT_BROKER_TOKEN"
            value_from {
              secret_key_ref {
                name     = kubernetes_secret_v1.vault.metadata[0].name
                key      = "VAULT_BROKER_TOKEN"
                optional = true
              }
            }
          }

          env_from {
            config_map_ref {
              name = kubernetes_config_map_v1.branding_defaults.metadata[0].name
            }
          }

          env_from {
            config_map_ref {
              name = kubernetes_config_map_v1.channels_config.metadata[0].name
            }
          }

          security_context {
            allow_privilege_escalation = false
            capabilities {
              drop = ["ALL"]
            }
          }

          resources {
            requests = {
              cpu    = "100m"
              memory = "128Mi"
            }
            limits = {
              cpu    = "1500m"
              memory = "1Gi"
            }
          }

          volume_mount {
            name       = "telegram-bot-state"
            mount_path = "/data/telegram-bot"
          }
          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        volume {
          name = "telegram-bot-state"
          persistent_volume_claim {
            claim_name = kubernetes_persistent_volume_claim_v1.telegram_state[0].metadata[0].name
          }
        }
        volume {
          name = "tmp"
          empty_dir {
            size_limit = "128Mi"
          }
        }
      }
    }
  }
}

resource "kubernetes_service_v1" "whatsapp_bot" {
  count = local.whatsapp_enabled ? 1 : 0

  metadata {
    name      = "whatsapp-bot"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "whatsapp-bot"
      "app.kubernetes.io/component" = "adapter"
    })
  }

  spec {
    type = "ClusterIP"
    selector = {
      "app.kubernetes.io/name" = "whatsapp-bot"
    }
    port {
      name        = "http"
      port        = 3250
      target_port = "http"
      protocol    = "TCP"
    }
  }
}

resource "kubernetes_deployment_v1" "whatsapp_bot" {
  count = local.whatsapp_enabled ? 1 : 0

  metadata {
    name      = "whatsapp-bot"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "whatsapp-bot"
      "app.kubernetes.io/component" = "adapter"
    })
  }

  spec {
    replicas = 1

    selector {
      match_labels = {
        "app.kubernetes.io/name" = "whatsapp-bot"
      }
    }

    template {
      metadata {
        labels = merge(local.common_labels, {
          "app.kubernetes.io/name"      = "whatsapp-bot"
          "app.kubernetes.io/component" = "adapter"
        })
      }

      spec {
        priority_class_name              = kubernetes_priority_class_v1.control_plane.metadata[0].name
        automount_service_account_token  = false
        enable_service_links             = false
        termination_grace_period_seconds = 15

        security_context {
          run_as_non_root = true
          run_as_user     = 1000
          run_as_group    = 1000
          fs_group        = 1000
          seccomp_profile {
            type = "RuntimeDefault"
          }
        }

        container {
          name              = "whatsapp-bot"
          image             = var.images.whatsapp_bot
          image_pull_policy = var.image_pull_policy

          port {
            name           = "http"
            container_port = 3250
            protocol       = "TCP"
          }

          env {
            name  = "NODE_OPTIONS"
            value = "--dns-result-order=ipv4first"
          }
          env {
            name  = "WHATSAPP_BOT_PORT"
            value = "3250"
          }
          env {
            name  = "OMOS_GATEWAY_URL"
            value = "http://gateway:3220"
          }
          env {
            name  = "WHATSAPP_ENABLED"
            value = "1"
          }
          env {
            name  = "WHATSAPP_PROVIDER"
            value = local.whatsapp_provider
          }
          env {
            name = "OMOS_GATEWAY_TOKEN"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.gateway.metadata[0].name
                key  = "OMOS_GATEWAY_TOKEN"
              }
            }
          }

          env_from {
            config_map_ref {
              name = kubernetes_config_map_v1.branding_defaults.metadata[0].name
            }
          }

          env_from {
            config_map_ref {
              name = kubernetes_config_map_v1.channels_config.metadata[0].name
            }
          }

          env_from {
            secret_ref {
              name     = kubernetes_secret_v1.whatsapp[0].metadata[0].name
              optional = true
            }
          }

          security_context {
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities {
              drop = ["ALL"]
            }
          }

          resources {
            requests = {
              cpu    = "50m"
              memory = "64Mi"
            }
            limits = {
              cpu    = "250m"
              memory = "256Mi"
            }
          }

          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        volume {
          name = "tmp"
          empty_dir {
            size_limit = "32Mi"
          }
        }
      }
    }
  }
}

resource "kubernetes_service_v1" "vault_broker" {
  metadata {
    name      = "vault-broker"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "vault-broker"
      "app.kubernetes.io/component" = "security"
    })
  }

  spec {
    type = "ClusterIP"
    selector = {
      "app.kubernetes.io/name" = "vault-broker"
    }
    port {
      name        = "http"
      port        = 3230
      target_port = "http"
      protocol    = "TCP"
    }
  }
}

resource "kubernetes_stateful_set_v1" "vault_broker" {
  metadata {
    name      = "vault-broker"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "vault-broker"
      "app.kubernetes.io/component" = "security"
    })
  }

  spec {
    service_name = kubernetes_service_v1.vault_broker.metadata[0].name
    replicas     = 1

    selector {
      match_labels = {
        "app.kubernetes.io/name" = "vault-broker"
      }
    }

    template {
      metadata {
        labels = merge(local.common_labels, {
          "app.kubernetes.io/name"      = "vault-broker"
          "app.kubernetes.io/component" = "security"
        })
      }

      spec {
        priority_class_name              = kubernetes_priority_class_v1.control_plane.metadata[0].name
        automount_service_account_token  = false
        termination_grace_period_seconds = 15

        security_context {
          run_as_non_root = true
          run_as_user     = 1000
          run_as_group    = 1000
          fs_group        = 1000
          seccomp_profile {
            type = "RuntimeDefault"
          }
        }

        container {
          name              = "vault-broker"
          image             = var.images.vault_broker
          image_pull_policy = var.image_pull_policy

          port {
            name           = "http"
            container_port = 3230
            protocol       = "TCP"
          }

          env {
            name  = "VAULT_BACKEND"
            value = var.vault_backend
          }
          env {
            name  = "VAULT_DATA_DIR"
            value = "/data/vault"
          }
          env {
            name  = "VAULT_NOTIFY_URL"
            value = "http://telegram-bot:8090/internal/vault-event"
          }
          env {
            name  = "GATEWAY_URL"
            value = "http://gateway:3220"
          }
          env {
            name  = "VAULT_PUBLIC_ORIGIN"
            value = "https://${var.public_host}"
          }
          env {
            name  = "VAULT_NEO_NAMESPACE"
            value = kubernetes_namespace_v1.sandboxes.metadata[0].name
          }
          env {
            name = "VAULT_MASTER_KEY"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.vault.metadata[0].name
                key  = "VAULT_MASTER_KEY"
              }
            }
          }
          env {
            name = "VAULT_BROKER_TOKEN"
            value_from {
              secret_key_ref {
                name = kubernetes_secret_v1.vault.metadata[0].name
                key  = "VAULT_BROKER_TOKEN"
              }
            }
          }

          env_from {
            config_map_ref {
              name     = kubernetes_config_map_v1.branding_defaults.metadata[0].name
              optional = true
            }
          }

          security_context {
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities {
              drop = ["ALL"]
            }
          }

          resources {
            requests = {
              cpu    = "100m"
              memory = "128Mi"
            }
            limits = {
              cpu    = "500m"
              memory = "512Mi"
            }
          }

          volume_mount {
            name       = "vault-data"
            mount_path = "/data/vault"
          }
          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        volume {
          name = "tmp"
          empty_dir {
            size_limit = "32Mi"
          }
        }
      }
    }

    volume_claim_template {
      metadata {
        name = "vault-data"
      }
      spec {
        access_modes = ["ReadWriteOnce"]
        resources {
          requests = {
            storage = "1Gi"
          }
        }
      }
    }
  }
}

###############################################################################
# 6. gVisor RuntimeClass & 3-Tier Agent Sandbox Templates / WarmPools
###############################################################################

resource "kubernetes_runtime_class_v1" "gvisor" {
  metadata {
    name = "gvisor"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "sandbox-runtime"
    })
  }
  handler = "runsc"
}

resource "kubernetes_manifest" "sandbox_template" {
  for_each = var.enable_agent_sandbox_crds ? local.sandbox_tiers : {}

  manifest = {
    apiVersion = "extensions.agents.x-k8s.io/v1alpha1"
    kind       = "SandboxTemplate"
    metadata = {
      name      = each.value.name
      namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
      labels = merge(local.common_labels, {
        "app.kubernetes.io/component" = "sandbox"
        "omos.io/trust-tier"          = each.key
      })
    }
    spec = {
      podTemplate = {
        metadata = {
          labels = merge(local.common_labels, {
            "app.kubernetes.io/component" = "sandbox"
            "omos.io/trust-tier"          = each.key
            "omos.io/sandbox-profile"     = each.value.name
          })
        }
        spec = {
          priorityClassName             = kubernetes_priority_class_v1.sandbox_workload.metadata[0].name
          runtimeClassName              = var.sandbox_runtime_class
          automountServiceAccountToken  = false
          terminationGracePeriodSeconds = 20
          securityContext = {
            runAsNonRoot = true
            runAsUser    = 1000
            runAsGroup   = 1000
            fsGroup      = 1000
            seccompProfile = {
              type = "RuntimeDefault"
            }
          }
          containers = [
            {
              name            = each.value.container
              image           = var.images.sandbox_worker
              imagePullPolicy = var.image_pull_policy
              args            = ["/bin/sh", "-c", "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done"]
              env             = each.value.env
              securityContext = {
                allowPrivilegeEscalation = false
                readOnlyRootFilesystem   = each.value.read_only
                capabilities = {
                  drop = ["ALL"]
                }
              }
              resources = {
                requests = {
                  cpu    = each.value.cpu_req
                  memory = each.value.mem_req
                }
                limits = {
                  cpu    = each.value.cpu_lim
                  memory = each.value.mem_lim
                }
              }
              volumeMounts = concat(
                each.value.workspace_vol != "" ? [{
                  name      = each.value.workspace_vol
                  mountPath = "/workspace"
                }] : [],
                [{
                  name      = "tmp"
                  mountPath = "/tmp"
                }]
              )
            }
          ]
          volumes = concat(
            each.value.workspace_vol != "" ? [{
              name = each.value.workspace_vol
              emptyDir = {
                sizeLimit = each.value.workspace_lim
              }
            }] : [],
            [{
              name = "tmp"
              emptyDir = {
                sizeLimit = "512Mi"
              }
            }]
          )
        }
      }
    }
  }

  depends_on = [
    kubernetes_namespace_v1.sandboxes,
    kubernetes_priority_class_v1.sandbox_workload,
    kubernetes_runtime_class_v1.gvisor,
  ]
}

resource "kubernetes_manifest" "sandbox_warm_pool" {
  for_each = var.enable_agent_sandbox_crds ? local.sandbox_tiers : {}

  manifest = {
    apiVersion = "extensions.agents.x-k8s.io/v1alpha1"
    kind       = "SandboxWarmPool"
    metadata = {
      name      = each.value.pool_name
      namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
      labels = merge(local.common_labels, {
        "app.kubernetes.io/component" = "sandbox-pool"
        "omos.io/trust-tier"          = each.key
      })
    }
    spec = {
      replicas = each.value.replicas
      sandboxTemplateRef = {
        name = each.value.name
      }
    }
  }

  depends_on = [kubernetes_manifest.sandbox_template]
}

###############################################################################
# 7. Zero-Trust NetworkPolicies
###############################################################################

resource "kubernetes_network_policy_v1" "sandboxes_default_deny" {
  metadata {
    name      = "sandboxes-default-deny-all"
    namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "network-policy"
    })
  }

  spec {
    pod_selector {}
    policy_types = ["Ingress", "Egress"]
  }
}

resource "kubernetes_network_policy_v1" "sandboxes_allow_dns" {
  metadata {
    name      = "sandboxes-allow-dns"
    namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "network-policy"
    })
  }

  spec {
    pod_selector {}
    policy_types = ["Egress"]

    egress {
      to {
        namespace_selector {
          match_labels = {
            "kubernetes.io/metadata.name" = "kube-system"
          }
        }
        pod_selector {
          match_labels = {
            "k8s-app" = "kube-dns"
          }
        }
      }
      ports {
        protocol = "UDP"
        port     = "53"
      }
      ports {
        protocol = "TCP"
        port     = "53"
      }
    }
  }
}

resource "kubernetes_network_policy_v1" "sandbox_private_egress" {
  metadata {
    name      = "sandbox-private-egress"
    namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "network-policy"
      "omos.io/trust-tier"          = "private"
    })
  }

  spec {
    pod_selector {
      match_labels = {
        "omos.io/trust-tier" = "private"
      }
    }
    policy_types = ["Egress"]

    egress {
      to {
        namespace_selector {
          match_labels = {
            "kubernetes.io/metadata.name" = var.namespace_system
          }
        }
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "gateway"
          }
        }
      }
      ports {
        protocol = "TCP"
        port     = "3220"
      }
    }

    egress {
      to {
        ip_block {
          cidr = "0.0.0.0/0"
          except = [
            "10.0.0.0/8",
            "172.16.0.0/12",
            "192.168.0.0/16",
            "169.254.0.0/16",
            "127.0.0.0/8",
          ]
        }
      }
    }
  }
}

resource "kubernetes_network_policy_v1" "sandbox_shared_egress" {
  metadata {
    name      = "sandbox-shared-egress"
    namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "network-policy"
      "omos.io/trust-tier"          = "shared"
    })
  }

  spec {
    pod_selector {
      match_labels = {
        "omos.io/trust-tier" = "shared"
      }
    }
    policy_types = ["Egress"]

    egress {
      to {
        namespace_selector {
          match_labels = {
            "kubernetes.io/metadata.name" = var.namespace_system
          }
        }
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "gateway"
          }
        }
      }
      ports {
        protocol = "TCP"
        port     = "3220"
      }
    }

    egress {
      to {
        ip_block {
          cidr = "0.0.0.0/0"
          except = [
            "10.0.0.0/8",
            "172.16.0.0/12",
            "192.168.0.0/16",
            "169.254.0.0/16",
            "127.0.0.0/8",
          ]
        }
      }
    }
  }
}

resource "kubernetes_network_policy_v1" "sandbox_untrusted_egress" {
  metadata {
    name      = "sandbox-untrusted-egress"
    namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "network-policy"
      "omos.io/trust-tier"          = "untrusted"
    })
  }

  spec {
    pod_selector {
      match_labels = {
        "omos.io/trust-tier" = "untrusted"
      }
    }
    policy_types = ["Egress"]

    egress {
      to {
        ip_block {
          cidr = "0.0.0.0/0"
          except = [
            "10.0.0.0/8",
            "172.16.0.0/12",
            "192.168.0.0/16",
            "169.254.0.0/16",
            "127.0.0.0/8",
          ]
        }
      }
      ports {
        protocol = "TCP"
        port     = "443"
      }
      ports {
        protocol = "TCP"
        port     = "80"
      }
    }
  }
}

resource "kubernetes_network_policy_v1" "browser_surfaces_egress" {
  metadata {
    name      = "browser-surfaces-egress"
    namespace = kubernetes_namespace_v1.sandboxes.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "network-policy"
      "omos.io/surface"             = "browser"
    })
  }

  spec {
    pod_selector {
      match_labels = {
        "omos.io/surface" = "browser"
      }
    }
    policy_types = ["Egress"]

    egress {
      to {
        ip_block {
          cidr = "0.0.0.0/0"
          except = [
            "10.0.0.0/8",
            "172.16.0.0/12",
            "192.168.0.0/16",
            "169.254.0.0/16",
            "127.0.0.0/8",
          ]
        }
      }
    }
  }
}

resource "kubernetes_network_policy_v1" "vault_broker_ingress" {
  metadata {
    name      = "vault-broker-ingress-isolation"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "network-policy"
    })
  }

  spec {
    pod_selector {
      match_labels = {
        "app.kubernetes.io/name" = "vault-broker"
      }
    }
    policy_types = ["Ingress"]

    ingress {
      from {
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "gateway"
          }
        }
      }
      from {
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "telegram-bot"
          }
        }
      }
      from {
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "caddy"
          }
        }
      }
      ports {
        protocol = "TCP"
        port     = "3230"
      }
    }
  }
}

resource "kubernetes_network_policy_v1" "gateway_ingress" {
  metadata {
    name      = "gateway-ingress-isolation"
    namespace = kubernetes_namespace_v1.system.metadata[0].name
    labels = merge(local.common_labels, {
      "app.kubernetes.io/component" = "network-policy"
    })
  }

  spec {
    pod_selector {
      match_labels = {
        "app.kubernetes.io/name" = "gateway"
      }
    }
    policy_types = ["Ingress"]

    ingress {
      from {
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "caddy"
          }
        }
      }
      from {
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "telegram-bot"
          }
        }
      }
      from {
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "whatsapp-bot"
          }
        }
      }
      from {
        pod_selector {
          match_labels = {
            "app.kubernetes.io/name" = "vault-broker"
          }
        }
      }
      from {
        namespace_selector {
          match_labels = {
            "kubernetes.io/metadata.name" = var.namespace_sandboxes
          }
        }
        pod_selector {
          match_labels = {
            "omos.io/trust-tier" = "private"
          }
        }
      }
      from {
        namespace_selector {
          match_labels = {
            "kubernetes.io/metadata.name" = var.namespace_sandboxes
          }
        }
        pod_selector {
          match_labels = {
            "omos.io/trust-tier" = "shared"
          }
        }
      }
      ports {
        protocol = "TCP"
        port     = "3220"
      }
    }
  }
}

###############################################################################
# 8. Optional Kubernetes Cluster Autoscaler (GCP MIG or Hetzner Cloud)
###############################################################################

resource "kubernetes_service_account_v1" "autoscaler" {
  count = local.autoscaler_active ? 1 : 0

  metadata {
    name      = "cluster-autoscaler"
    namespace = "kube-system"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "cluster-autoscaler"
      "app.kubernetes.io/component" = "autoscaler"
    })
  }
}

resource "kubernetes_cluster_role_v1" "autoscaler" {
  count = local.autoscaler_active ? 1 : 0

  metadata {
    name = "omos-cluster-autoscaler"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "cluster-autoscaler"
      "app.kubernetes.io/component" = "autoscaler"
    })
  }

  rule {
    api_groups = [""]
    resources  = ["events", "endpoints"]
    verbs      = ["create", "patch"]
  }
  rule {
    api_groups = [""]
    resources  = ["pods/eviction"]
    verbs      = ["create"]
  }
  rule {
    api_groups = [""]
    resources  = ["pods/status"]
    verbs      = ["update"]
  }
  rule {
    api_groups     = [""]
    resources      = ["endpoints"]
    resource_names = ["cluster-autoscaler"]
    verbs          = ["get", "update"]
  }
  rule {
    api_groups = [""]
    resources  = ["nodes"]
    verbs      = ["watch", "list", "get", "update"]
  }
  rule {
    api_groups = [""]
    resources  = ["namespaces", "pods", "services", "replicationcontrollers", "persistentvolumeclaims", "persistentvolumes"]
    verbs      = ["watch", "list", "get"]
  }
  rule {
    api_groups = ["extensions", "apps"]
    resources  = ["daemonsets", "replicasets", "statefulsets"]
    verbs      = ["watch", "list", "get"]
  }
  rule {
    api_groups = ["policy"]
    resources  = ["poddisruptionbudgets"]
    verbs      = ["watch", "list"]
  }
  rule {
    api_groups = ["storage.k8s.io"]
    resources  = ["storageclasses", "csinodes", "csidrivers", "csistoragecapacities", "volumeattachments"]
    verbs      = ["watch", "list", "get"]
  }
  rule {
    api_groups = ["batch"]
    resources  = ["jobs", "cronjobs"]
    verbs      = ["watch", "list", "get"]
  }
  rule {
    api_groups = ["coordination.k8s.io"]
    resources  = ["leases"]
    verbs      = ["create"]
  }
  rule {
    api_groups     = ["coordination.k8s.io"]
    resource_names = ["cluster-autoscaler"]
    resources      = ["leases"]
    verbs          = ["get", "update"]
  }
}

resource "kubernetes_cluster_role_binding_v1" "autoscaler" {
  count = local.autoscaler_active ? 1 : 0

  metadata {
    name = "omos-cluster-autoscaler"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "cluster-autoscaler"
      "app.kubernetes.io/component" = "autoscaler"
    })
  }

  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "ClusterRole"
    name      = kubernetes_cluster_role_v1.autoscaler[0].metadata[0].name
  }

  subject {
    kind      = "ServiceAccount"
    name      = kubernetes_service_account_v1.autoscaler[0].metadata[0].name
    namespace = "kube-system"
  }
}

resource "kubernetes_role_v1" "autoscaler" {
  count = local.autoscaler_active ? 1 : 0

  metadata {
    name      = "omos-cluster-autoscaler"
    namespace = "kube-system"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "cluster-autoscaler"
      "app.kubernetes.io/component" = "autoscaler"
    })
  }

  rule {
    api_groups = [""]
    resources  = ["configmaps"]
    verbs      = ["create", "list", "watch"]
  }
  rule {
    api_groups     = [""]
    resources      = ["configmaps"]
    resource_names = ["cluster-autoscaler-status", "cluster-autoscaler-priority-expander"]
    verbs          = ["delete", "get", "update", "watch"]
  }
}

resource "kubernetes_role_binding_v1" "autoscaler" {
  count = local.autoscaler_active ? 1 : 0

  metadata {
    name      = "omos-cluster-autoscaler"
    namespace = "kube-system"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "cluster-autoscaler"
      "app.kubernetes.io/component" = "autoscaler"
    })
  }

  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "Role"
    name      = kubernetes_role_v1.autoscaler[0].metadata[0].name
  }

  subject {
    kind      = "ServiceAccount"
    name      = kubernetes_service_account_v1.autoscaler[0].metadata[0].name
    namespace = "kube-system"
  }
}

resource "kubernetes_secret_v1" "hetzner_autoscaler" {
  count = local.autoscaler_active && var.autoscaler.provider == "hetzner" ? 1 : 0

  metadata {
    name      = "hetzner-autoscaler-secret"
    namespace = "kube-system"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "cluster-autoscaler"
      "app.kubernetes.io/component" = "autoscaler"
    })
  }

  type = "Opaque"
  data = {
    HCLOUD_TOKEN      = var.hetzner_autoscaler_token
    HCLOUD_CLOUD_INIT = var.hetzner_autoscaler_cloud_init_b64
    HCLOUD_NETWORK    = var.autoscaler.hetzner_network
    HCLOUD_FIREWALL   = var.autoscaler.hetzner_firewall
    HCLOUD_SSH_KEY    = var.autoscaler.hetzner_ssh_key
  }
}

resource "kubernetes_deployment_v1" "autoscaler" {
  count = local.autoscaler_active ? 1 : 0

  metadata {
    name      = "cluster-autoscaler"
    namespace = "kube-system"
    labels = merge(local.common_labels, {
      "app.kubernetes.io/name"      = "cluster-autoscaler"
      "app.kubernetes.io/component" = "autoscaler"
      "omos.io/autoscaler-provider" = var.autoscaler.provider
    })
  }

  spec {
    replicas = 1

    selector {
      match_labels = {
        "app.kubernetes.io/name" = "cluster-autoscaler"
      }
    }

    template {
      metadata {
        labels = merge(local.common_labels, {
          "app.kubernetes.io/name"      = "cluster-autoscaler"
          "app.kubernetes.io/component" = "autoscaler"
        })
        annotations = {
          "cluster-autoscaler.kubernetes.io/safe-to-evict" = "false"
        }
      }

      spec {
        priority_class_name  = "system-cluster-critical"
        service_account_name = kubernetes_service_account_v1.autoscaler[0].metadata[0].name

        node_selector = {
          "node-role.kubernetes.io/control-plane" = "true"
        }

        toleration {
          key      = "node-role.kubernetes.io/control-plane"
          operator = "Exists"
          effect   = "NoSchedule"
        }

        security_context {
          run_as_non_root = true
          run_as_user     = 65534
          run_as_group    = 65534
          seccomp_profile {
            type = "RuntimeDefault"
          }
        }

        container {
          name              = "cluster-autoscaler"
          image             = var.images.autoscaler
          image_pull_policy = "IfNotPresent"
          command = [
            "./cluster-autoscaler",
            "--v=2",
            "--stderrthreshold=info",
            "--cloud-provider=${var.autoscaler.provider == "gcp" ? "gce" : "hetzner"}",
            local.autoscaler_nodes_arg,
            "--scale-down-unneeded-time=${var.autoscaler.scale_down_unneeded_time}",
            "--scale-down-utilization-threshold=${tostring(var.autoscaler.scale_down_utilization_threshold)}",
            "--skip-nodes-with-local-storage=false",
            "--skip-nodes-with-system-pods=false",
            "--balance-similar-node-groups",
            "--expander=least-waste",
            "--leader-elect=true",
            "--leader-elect-resource-lock=leases",
          ]

          dynamic "env" {
            for_each = var.autoscaler.provider == "hetzner" ? [
              { name = "HCLOUD_TOKEN", key = "HCLOUD_TOKEN", optional = false },
              { name = "HCLOUD_CLOUD_INIT", key = "HCLOUD_CLOUD_INIT", optional = false },
              { name = "HCLOUD_NETWORK", key = "HCLOUD_NETWORK", optional = true },
              { name = "HCLOUD_FIREWALL", key = "HCLOUD_FIREWALL", optional = true },
              { name = "HCLOUD_SSH_KEY", key = "HCLOUD_SSH_KEY", optional = true },
            ] : []
            content {
              name = env.value.name
              value_from {
                secret_key_ref {
                  name     = kubernetes_secret_v1.hetzner_autoscaler[0].metadata[0].name
                  key      = env.value.key
                  optional = env.value.optional
                }
              }
            }
          }

          port {
            name           = "metrics"
            container_port = 8085
            protocol       = "TCP"
          }

          security_context {
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities {
              drop = ["ALL"]
            }
          }

          resources {
            requests = {
              cpu    = "50m"
              memory = "128Mi"
            }
            limits = {
              cpu    = "300m"
              memory = "512Mi"
            }
          }

          volume_mount {
            name       = "ssl-certs"
            mount_path = "/etc/ssl/certs/ca-certificates.crt"
            read_only  = true
          }
        }

        volume {
          name = "ssl-certs"
          host_path {
            path = "/etc/ssl/certs/ca-certificates.crt"
            type = "File"
          }
        }
      }
    }
  }
}
