-- 下单量监控：站点配置 + 日聚合（站点×下单日×商家×路由码×邮编），不存运单明细。
CREATE TABLE IF NOT EXISTS "order_volume_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"station_code" varchar(64) NOT NULL,
	"station_name" varchar(255) DEFAULT '' NOT NULL,
	"region_code" varchar(32) DEFAULT '' NOT NULL,
	"is_enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "order_volume_configs" ADD CONSTRAINT "order_volume_configs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "order_volume_configs" ADD CONSTRAINT "order_volume_configs_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "order_volume_configs_station_unique" ON "order_volume_configs" USING btree ("station_code");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "order_volume_daily" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"station_code" varchar(64) NOT NULL,
	"stat_date" varchar(10) NOT NULL,
	"client_code" varchar(64) DEFAULT '' NOT NULL,
	"client_name" varchar(255) DEFAULT '' NOT NULL,
	"route_code" varchar(64) DEFAULT '' NOT NULL,
	"zip_code" varchar(32) DEFAULT '' NOT NULL,
	"city" varchar(128) DEFAULT '' NOT NULL,
	"province" varchar(128) DEFAULT '' NOT NULL,
	"waybill_count" integer DEFAULT 0 NOT NULL,
	"piece_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "order_volume_daily_unique" ON "order_volume_daily" USING btree ("station_code","stat_date","client_code","route_code","zip_code");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_volume_daily_date_idx" ON "order_volume_daily" USING btree ("stat_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_volume_daily_client_idx" ON "order_volume_daily" USING btree ("station_code","client_code","stat_date");
