/** Reads the schedules Sysmate writes in plain words. Anything else shows as written. */
export function describeCron(cron: string) {
  const [minute, hour, date, month, weekday] = cron.trim().split(/\s+/);
  if (cron.trim() === "*/15 * * * *") return "Every 15 minutes";
  if (minute === "0" && hour === "*" && date === "*" && month === "*" && weekday === "*") return "Every hour";
  if (!/^\d+$/.test(minute ?? "") || !/^\d+$/.test(hour ?? "") || month !== "*") return cron;
  const time = new Date(2000, 0, 1, Number(hour), Number(minute)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (date === "*" && weekday === "*") return `Every day at ${time}`;
  if (date === "1" && weekday === "*") return `Monthly on the 1st at ${time}`;
  if (date === "*" && /^[1-7](,[1-7])*$/.test(weekday ?? "")) {
    const days = weekday?.split(",").map((day) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][Number(day) - 1]);
    return `${days?.join(", ")} at ${time}`;
  }
  return cron;
}
