import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import {
	assistanceQueueOptions,
	assistanceQueues,
} from "./capture/assistance-provider.ts";
import { db, pool } from "./database.ts";
import { codeRunQueue } from "./interviews/code-runs.ts";
import { createQueueClient, intakeQueue, probeQueue } from "./jobs.ts";
import { errorClass, logger } from "./logger.ts";

import {
	preparationQueueOptions,
	preparationQueues,
} from "./preparation/config.ts";

const boss = createQueueClient({ migrate: true });
try {
	await migrate(db, {
		migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
	});
	await boss.start();
	await boss.createQueue(probeQueue);
	for (const queue of Object.values(assistanceQueues))
		await boss.createQueue(queue, assistanceQueueOptions);
	for (const queue of Object.values(preparationQueues)) {
		await boss.createQueue(queue, preparationQueueOptions);
	}
	await boss.createQueue(codeRunQueue, {
		policy: "singleton",
		expireInSeconds: 30,
		retryLimit: 2,
		retryDelay: 1,
	});
	await boss.createQueue(intakeQueue, {
		expireInSeconds: 40,
		retryLimit: 2,
		retryDelay: 2,
		retryBackoff: true,
		retryDelayMax: 8,
	});
	logger.info("Database and queue migrations complete");
} catch (error) {
	logger.error({ errorClass: errorClass(error) }, "Migration failed");
	process.exitCode = 1;
} finally {
	await boss.stop();
	await pool.end();
}
