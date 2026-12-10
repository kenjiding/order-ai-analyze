-- 记录哪些站点哪天拉取成功过：没有这张表，拉取失败的日期会被当成单量下跌。
CREATE TABLE IF NOT EXISTS "order_volume_pulls" (
	"station_code" varchar(64) NOT NULL,
	"stat_date" varchar(10) NOT NULL,
	"detail_rows" integer DEFAULT 0 NOT NULL,
	"pulled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_volume_pulls_station_code_stat_date_pk" PRIMARY KEY("station_code","stat_date")
);
--> statement-breakpoint
INSERT INTO "order_volume_pulls" ("station_code", "stat_date", "detail_rows")
SELECT "station_code", "stat_date", sum("waybill_count")::int FROM "order_volume_daily" GROUP BY 1, 2
ON CONFLICT DO NOTHING;
