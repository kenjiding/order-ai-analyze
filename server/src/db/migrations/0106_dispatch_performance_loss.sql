CREATE TABLE IF NOT EXISTS "dispatch_performance_loss_waybills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"station_code" varchar(64) NOT NULL,
	"close_date" varchar(10) NOT NULL,
	"waybill_no" varchar(64) NOT NULL,
	"loss_type" varchar(8) NOT NULL,
	"supplier_key" varchar(512) DEFAULT '' NOT NULL,
	"supplier_name" varchar(255) DEFAULT '' NOT NULL,
	"vendor_code" varchar(64) DEFAULT '' NOT NULL,
	"route_code" varchar(128) DEFAULT '' NOT NULL,
	"is_whitelist" boolean DEFAULT false NOT NULL,
	"courier_code" varchar(64) DEFAULT '' NOT NULL,
	"courier_name" varchar(255) DEFAULT '' NOT NULL,
	"delivery_station_name" varchar(255) DEFAULT '' NOT NULL,
	"last_scan_station_name" varchar(255) DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "dispatch_performance_loss_waybills_unique" ON "dispatch_performance_loss_waybills" USING btree ("station_code","close_date","loss_type","waybill_no","supplier_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "dispatch_performance_loss_settled" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"station_code" varchar(64) NOT NULL,
	"close_date" varchar(10) NOT NULL,
	"settled_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "dispatch_performance_loss_settled_unique" ON "dispatch_performance_loss_settled" USING btree ("station_code","close_date");
