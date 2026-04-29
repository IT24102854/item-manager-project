import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import mongoose from "mongoose";
import dns from "dns";
import { execFile } from "child_process";
import itemRoutes from "./routes/itemRoutes.js";

dotenv.config();

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.json({ message: "Item Manager API is running..." });
});

app.use("/api/items", itemRoutes);

const PORT = process.env.PORT || 5000;

async function toNonSrvMongoUri(mongoUri) {
  if (!mongoUri || !mongoUri.startsWith("mongodb+srv://")) return mongoUri;

  // Convert mongodb+srv to mongodb using the Atlas shard hosts from the SRV record.
  // This avoids relying on `cluster0.*` being resolvable for non-SRV connections.
  const stripped = mongoUri.replace("mongodb+srv://", "");

  const atIdx = stripped.indexOf("@");
  if (atIdx === -1) return mongoUri;

  const authPart = stripped.slice(0, atIdx); // user:pass
  const hostAndPath = stripped.slice(atIdx + 1); // <srvHost>/<db>?<params>
  const slashIdx = hostAndPath.indexOf("/");
  if (slashIdx === -1) return mongoUri;

  const srvHost = hostAndPath.slice(0, slashIdx); // e.g. cluster0.xxxxx.mongodb.net
  const dbAndQuery = hostAndPath.slice(slashIdx); // /<db>?...

  const srvName = `_mongodb._tcp.${srvHost}`;
  try {
    const records = await dns.promises.resolveSrv(srvName);
    const targets = [
      ...new Set(
        records.map((r) => `${r.name.replace(/\.$/, "")}:${r.port}`)
      ),
    ];

    if (targets.length > 0) {
      let nonSrv = `mongodb://${authPart}@${targets.join(",")}${dbAndQuery}`;
      if (!nonSrv.includes("authSource=")) {
        nonSrv += nonSrv.includes("?")
          ? "&authSource=admin"
          : "?authSource=admin";
      }
      if (!nonSrv.includes("tls=") && !nonSrv.includes("ssl=")) {
        nonSrv += nonSrv.includes("?") ? "&tls=true" : "?tls=true";
      }
      return nonSrv;
    }
  } catch (e) {
    // Fall through to a best-effort conversion if SRV resolution fails.
    // On some networks `dns.promises.resolveSrv` can fail with ECONNREFUSED,
    // but `nslookup` may still succeed (as on your machine).
    if (e?.code === "ECONNREFUSED") {
      try {
        const nslookupResult = await new Promise((resolve, reject) => {
          execFile(
            "nslookup",
            ["-type=srv", srvName],
            { windowsHide: true },
            (err, stdout) => {
              if (err) return reject(err);
              resolve(stdout);
            }
          );
        });

        const hosts = [
          ...new Set(
            String(nslookupResult)
              .match(/svr hostname\s*=\s*([^\s\r\n]+)/gi)
              ?.map((m) => m.split("=").pop().trim().replace(/\.$/, "")) ||
              []
          ),
        ];

        if (hosts.length > 0) {
          const targets = hosts.map((h) => `${h}:27017`);
          let nonSrv = `mongodb://${authPart}@${targets.join(",")}${dbAndQuery}`;
          if (!nonSrv.includes("authSource=")) {
            nonSrv += nonSrv.includes("?")
              ? "&authSource=admin"
              : "?authSource=admin";
          }
          if (!nonSrv.includes("tls=") && !nonSrv.includes("ssl=")) {
            nonSrv += nonSrv.includes("?") ? "&tls=true" : "?tls=true";
          }
          return nonSrv;
        }
      } catch {
        // Ignore and fall back to conversion below.
      }
    }
  }

  // Best-effort fallback: add port to the SRV hostname (may still fail depending on Atlas/DNS).
  let nonSrv = mongoUri.replace("mongodb+srv://", "mongodb://");
  nonSrv = nonSrv.replace(/@([^/]+)\//, `@$1:27017/`);
  if (!nonSrv.includes("authSource=")) {
    nonSrv += nonSrv.includes("?") ? "&authSource=admin" : "?authSource=admin";
  }
  if (!nonSrv.includes("tls=") && !nonSrv.includes("ssl=")) {
    nonSrv += nonSrv.includes("?") ? "&tls=true" : "?tls=true";
  }
  return nonSrv;
}

async function startServer() {
  const mongoUri = process.env.MONGO_URI;
  const nonSrvUri =
    process.env.MONGO_URI_NON_SRV || (await toNonSrvMongoUri(mongoUri));
  const connectOptions = {
    // Fail fast so we see a clear error instead of hanging on network issues.
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
  };

  try {
    await mongoose.connect(mongoUri, connectOptions);
    console.log("MongoDB connected");
  } catch (error) {
    const message = error?.message || String(error);
    const isSrvLookupFailure =
      message.includes("querySrv") || message.includes("ECONNREFUSED");

    if (isSrvLookupFailure && nonSrvUri && nonSrvUri !== mongoUri) {
      console.warn("MongoDB SRV lookup failed; retrying with non-SRV connection.");
      await mongoose.connect(nonSrvUri, connectOptions);
      console.log("MongoDB connected (non-SRV)");
    } else {
      console.error("Database connection error:", message);
      process.exit(1);
    }
  }

  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();