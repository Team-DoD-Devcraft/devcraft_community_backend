import { model, Schema } from "mongoose";

export interface BlogDocument {
  title: string;
  slug: string;
  excerpt: string;
  content: string;
  coverImage?: string;
  tags: string[];
  authorId: string;
  authorName: string;
  status: "draft" | "published";
  publishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const blogSchema = new Schema<BlogDocument>(
  {
    title: { type: String, required: true, trim: true, maxlength: 160 },
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      unique: true,
      maxlength: 180,
    },
    excerpt: { type: String, required: true, trim: true, maxlength: 500 },
    content: { type: String, required: true, maxlength: 100_000 },
    coverImage: { type: String, trim: true, maxlength: 2_048 },
    tags: {
      type: [String],
      default: [],
      validate: [(tags: string[]) => tags.length <= 10, "A blog can have at most 10 tags"],
    },
    authorId: { type: String, required: true, trim: true, maxlength: 128 },
    authorName: { type: String, required: true, trim: true, maxlength: 100 },
    status: { type: String, enum: ["draft", "published"], default: "draft", required: true },
    publishedAt: { type: Date },
  },
  { timestamps: true, versionKey: false },
);

blogSchema.index({ status: 1, publishedAt: -1 });
blogSchema.index({ tags: 1, status: 1 });
blogSchema.index({ authorId: 1, status: 1, updatedAt: -1 });

export const Blog = model<BlogDocument>("Blog", blogSchema);
