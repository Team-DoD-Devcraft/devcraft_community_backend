import { model, Schema } from "mongoose";

export interface BlogInteractionDocument {
  blogId: string;
  userId: string;
  kind: "like" | "bookmark";
  createdAt: Date;
}

const blogInteractionSchema = new Schema<BlogInteractionDocument>(
  {
    blogId: { type: String, required: true, trim: true, maxlength: 128 },
    userId: { type: String, required: true, trim: true, maxlength: 128 },
    kind: { type: String, enum: ["like", "bookmark"], required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

blogInteractionSchema.index({ blogId: 1, userId: 1, kind: 1 }, { unique: true });
blogInteractionSchema.index({ userId: 1, kind: 1, createdAt: -1 });

export const BlogInteraction = model<BlogInteractionDocument>(
  "BlogInteraction",
  blogInteractionSchema,
);
