CREATE TABLE IF NOT EXISTS "station_inbound_scan_cache" (
	"station_code" varchar(64) NOT NULL,
	"data_date" varchar(10) NOT NULL,
	"records" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"record_count" integer DEFAULT 0 NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "station_inbound_scan_cache_station_date" ON "station_inbound_scan_cache" ("station_code", "data_date");
