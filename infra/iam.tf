# Least-privilege IAM user the app uses (from Vercel) to call Bedrock and S3.
# IAM itself is free. Bedrock is pay-per-token (a few cents for hackathon digests);
# S3 is pay-per-use. The access key/secret are outputs -> put them in Vercel env vars.

resource "aws_iam_user" "app" {
  name = "${var.project}-app"
}

resource "aws_iam_access_key" "app" {
  user = aws_iam_user.app.name
}

data "aws_caller_identity" "current" {}

locals {
  bedrock_profile_arn = "arn:aws:bedrock:${var.region}:${data.aws_caller_identity.current.account_id}:inference-profile/${var.bedrock_model_id}"
  # "us.anthropic.claude-…" -> "anthropic.claude-…"
  bedrock_foundation_model = replace(var.bedrock_model_id, "/^[a-z]+\\./", "")
}

resource "aws_iam_user_policy" "app" {
  name = "${var.project}-app-policy"
  user = aws_iam_user.app.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid      = "S3Objects"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.uploads.arn}/*"
      },
      {
        Sid      = "S3List"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = aws_s3_bucket.uploads.arn
      },
      {
        # Only the Claude inference profile the app uses. Leaked keys can't call other models,
        # but they CAN still call this one without the app's limits; see budget.tf.
        Sid      = "BedrockClaudeProfile"
        Effect   = "Allow"
        Action   = ["bedrock:InvokeModel"]
        Resource = local.bedrock_profile_arn
      },
      {
        # The profile sends requests to the model in several regions. The condition blocks
        # calling the model directly.
        Sid    = "BedrockClaudeViaProfile"
        Effect = "Allow"
        Action = ["bedrock:InvokeModel"]
        Resource = [
          for r in var.bedrock_profile_regions :
          "arn:aws:bedrock:${r}::foundation-model/${local.bedrock_foundation_model}"
        ]
        Condition = {
          StringEquals = { "bedrock:InferenceProfileArn" = local.bedrock_profile_arn }
        }
      },
      {
        # Embeddings for Ask.
        Sid      = "BedrockEmbeddings"
        Effect   = "Allow"
        Action   = ["bedrock:InvokeModel"]
        Resource = "arn:aws:bedrock:${var.region}::foundation-model/${var.bedrock_embed_model_id}"
      },
      {
        # Allow publishing escalation notifications to the SNS topic.
        Sid      = "SNSPublish"
        Effect   = "Allow"
        Action   = ["sns:Publish"]
        Resource = aws_sns_topic.escalations.arn
      },
      {
        # The /admin/system health monitor pings Bedrock with this unbilled metadata call
        # (src/lib/admin/system-health.ts). It only supports Resource = "*".
        Sid      = "BedrockHealthProbe"
        Effect   = "Allow"
        Action   = ["bedrock:ListFoundationModels"]
        Resource = "*"
      },
      {
        # Same monitor's SNS probe — read the escalations topic's attributes (unbilled).
        Sid      = "SNSHealthProbe"
        Effect   = "Allow"
        Action   = ["sns:GetTopicAttributes"]
        Resource = aws_sns_topic.escalations.arn
      }
      ], var.ses_identity == "" ? [] : [
      {
        Sid      = "SESSend"
        Effect   = "Allow"
        Action   = ["ses:SendEmail"]
        Resource = "arn:aws:ses:${var.region}:${data.aws_caller_identity.current.account_id}:identity/${var.ses_identity}"
      }
    ])
  })
}
