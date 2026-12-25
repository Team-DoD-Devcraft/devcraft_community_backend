import { model, Schema } from "mongoose";

export const COMMUNITY_TOPICS = [
  "Web Development",
  "AI & Machine Learning",
  "Career Growth",
  "Open Source",
  "Mobile Development",
] as const;

export type CommunityTopic = (typeof COMMUNITY_TOPICS)[number];

export interface CommunityDocument {
  slug: string;
  name: string;
  description: string;
  topic: CommunityTopic;
  ownerId: string;
  ownerName: string;
  memberIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

const communitySchema = new Schema<CommunityDocument>(
  {
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      unique: true,
      maxlength: 100,
    },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    description: { type: String, required: true, trim: true, maxlength: 1_000 },
    topic: { type: String, enum: COMMUNITY_TOPICS, required: true },
    ownerId: { type: String, required: true, trim: true, maxlength: 128 },
    ownerName: { type: String, required: true, trim: true, maxlength: 100 },
    memberIds: { type: [String], default: [] },
  },
  { timestamps: true, versionKey: false },
);

communitySchema.index({ topic: 1, createdAt: -1 });
communitySchema.index({ memberIds: 1, updatedAt: -1 });

export const Community = model<CommunityDocument>("Community", communitySchema);
