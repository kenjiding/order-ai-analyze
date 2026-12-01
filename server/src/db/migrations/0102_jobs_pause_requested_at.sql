-- AI 分析会话暂停/继续：协作式暂停标志，运行中的 job 自己轮询检查，不是真的中断执行
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "pause_requested_at" timestamp with time zone;
