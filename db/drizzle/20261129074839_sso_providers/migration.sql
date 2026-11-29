CREATE TABLE "sso_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"issuer" text NOT NULL,
	"oidc_config" text,
	"saml_config" text,
	"user_id" uuid,
	"provider_id" text NOT NULL,
	"organization_id" text,
	"domain" text NOT NULL,
	"domain_verified" boolean,
	"name" text,
	"source" text,
	"registration_access_token" text,
	"registration_client_uri" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_sso_providers_provider_id" ON "sso_providers" ("provider_id");--> statement-breakpoint
CREATE INDEX "idx_sso_providers_user_id" ON "sso_providers" ("user_id");--> statement-breakpoint
ALTER TABLE "sso_providers" ADD CONSTRAINT "sso_providers_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;