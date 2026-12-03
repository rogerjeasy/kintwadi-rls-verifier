variable "region" {
  description = "AWS region. Must have Bedrock + Claude for the AI features (us-east-1 recommended)."
  type        = string
  default     = "us-east-1"
}

variable "project" {
  description = "Project name, used to prefix resource names."
  type        = string
  default     = "carecircle"
}

variable "db_name" {
  description = "Initial database name created inside the Aurora cluster."
  type        = string
  default     = "carecircle"
}

variable "db_master_username" {
  description = "Aurora master username (admin). 'admin'/'postgres' work too; 'ccadmin' avoids reserved-word edge cases."
  type        = string
  default     = "ccadmin"
}

# ---- Cost levers (defaults = cheapest viable) -------------------------------

variable "min_acu" {
  description = "Aurora Serverless v2 minimum capacity. 0 = auto-pause to ~$0 when idle (cheapest). Use 0.5 if your engine version rejects 0."
  type        = number
  default     = 0
}

variable "max_acu" {
  description = "Aurora Serverless v2 maximum capacity. Caps the cost ceiling. 1 ACU is plenty for a hackathon demo."
  type        = number
  default     = 1
}

variable "backup_retention_days" {
  description = "Automated backup retention. 1 = minimum (cheapest)."
  type        = number
  default     = 1
}

# ---- Access / safety --------------------------------------------------------

variable "db_access_cidr" {
  description = "CIDR allowed to reach Postgres (5432). '0.0.0.0/0' lets Vercel's dynamic IPs connect (protected by SSL + password). Tighten to your IP for local-only."
  type        = string
  default     = "0.0.0.0/0"
}

variable "alert_email" {
  description = "Email address that receives the AWS budget alerts. REQUIRED."
  type        = string
}

variable "budget_limit_usd" {
  description = "Monthly budget, measured BEFORE credits. Emails at 50% and 90%; at 100% AWS automatically blocks Bedrock for the app."
  type        = string
  default     = "80"
}

# ---- Bedrock (must match the app's env, or AI features stop working) ---------

variable "bedrock_model_id" {
  description = "Claude inference-profile id. Must equal BEDROCK_MODEL_ID in the app env (printed in the Vercel production build log). REQUIRED: a wrong default would turn off AI."
  type        = string

  validation {
    condition     = can(regex("^[a-z]+\\.anthropic\\.", var.bedrock_model_id))
    error_message = "Use an inference-profile id such as us.anthropic.claude-…, not a bare model id or an ARN."
  }
}

variable "bedrock_profile_regions" {
  description = "Regions the inference profile can send requests to (listed in the Bedrock console)."
  type        = list(string)
  default     = ["us-east-1", "us-east-2", "us-west-2"]
}

variable "bedrock_embed_model_id" {
  description = "Embedding model id. Must equal BEDROCK_EMBED_MODEL_ID in the app env (or its default)."
  type        = string
  default     = "amazon.titan-embed-text-v2:0"
}

variable "app_role_names" {
  description = "IAM role NAMES (not ARNs) the app uses, such as the Vercel OIDC role, so the budget stop covers them. REQUIRED: use [] only if production has no AWS_ROLE_ARN."
  type        = list(string)

  validation {
    condition     = alltrue([for name in var.app_role_names : can(regex("^[A-Za-z0-9_+=,.@-]+$", name))])
    error_message = "Use role names only, not ARNs or paths."
  }
}

variable "ses_identity" {
  description = "Verified SES domain or address the app sends from. Set it only if production sends email with SES using this IAM user's keys."
  type        = string
  default     = ""
}
