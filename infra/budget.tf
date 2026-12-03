# Cost guardrail: emails at 50%, 90% and forecasted 100%, and at 100% of ACTUAL spend it
# automatically blocks Bedrock for the app (see the action below).
#
# This is a backstop, not a hard cap. AWS billing data can be hours behind, so spending can
# pass the limit before it triggers. The app's own daily limits are what act immediately.

resource "aws_budgets_budget" "monthly" {
  name         = "${var.project}-monthly"
  budget_type  = "COST"
  limit_amount = var.budget_limit_usd
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Measure usage BEFORE credits. By default, credits are subtracted, so the budget can stay
  # near $0 while someone uses up all your credits.
  cost_types {
    include_credit = false
    include_refund = false
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 50
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 90
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}

# ---- Automatic stop at 100% --------------------------------------------------
# AWS attaches this deny policy to the app's IAM user, and to any roles in var.app_role_names.
# A deny overrides every allow, so it also stops leaked keys for those identities.
# It doesn't cover other identities in the account, such as your own admin user.

resource "aws_iam_policy" "deny_bedrock" {
  name        = "${var.project}-budget-deny-bedrock"
  description = "Attached automatically when the monthly budget is used up."

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "BudgetStop"
      Effect = "Deny"
      Action = [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
      ]
      Resource = "*"
    }]
  })
}

# Lets AWS Budgets attach and detach that one policy, and only on the app's identities.
resource "aws_iam_role" "budget_action" {
  name = "${var.project}-budget-action"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "budgets.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_iam_role_policy" "budget_action" {
  name = "attach-bedrock-deny"
  role = aws_iam_role.budget_action.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "iam:AttachUserPolicy",
        "iam:DetachUserPolicy",
        "iam:AttachRolePolicy",
        "iam:DetachRolePolicy",
      ]
      Resource = concat(
        [aws_iam_user.app.arn],
        [for name in var.app_role_names : "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${name}"],
      )
      Condition = {
        ArnEquals = { "iam:PolicyARN" = aws_iam_policy.deny_bedrock.arn }
      }
    }]
  })
}

resource "aws_budgets_budget_action" "stop_bedrock" {
  budget_name        = aws_budgets_budget.monthly.name
  action_type        = "APPLY_IAM_POLICY"
  approval_model     = "AUTOMATIC"
  notification_type  = "ACTUAL"
  execution_role_arn = aws_iam_role.budget_action.arn

  action_threshold {
    action_threshold_type  = "PERCENTAGE"
    action_threshold_value = 100
  }

  definition {
    iam_action_definition {
      policy_arn = aws_iam_policy.deny_bedrock.arn
      users      = [aws_iam_user.app.name]
      roles      = length(var.app_role_names) > 0 ? var.app_role_names : null
    }
  }

  subscriber {
    address           = var.alert_email
    subscription_type = "EMAIL"
  }

  depends_on = [aws_iam_role_policy.budget_action]
}
