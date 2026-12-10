import mongoose from "mongoose";

const DATABASE_NAME = "devcraft_blogs_community";

export async function connectToDatabase(uri: string): Promise<void> {
  if (mongoose.connection.readyState === 1) {
    if (mongoose.connection.name !== DATABASE_NAME) {
      throw new Error("Mongoose is already connected to an unexpected database.");
    }
    return;
  }

  await mongoose.connect(uri, {
    dbName: DATABASE_NAME,
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
  });

  if (mongoose.connection.name !== DATABASE_NAME) {
    await mongoose.disconnect();
    throw new Error("Connected database name did not match the assigned database.");
  }
}

export async function disconnectFromDatabase(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
