import { model, Schema, Types } from "mongoose";

export interface CommunityMessageDocument {
  communityId: Types.ObjectId;
  authorId: string;
  authorName: string;
  body: string;
  clientMessageId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const communityMessageSchema = new Schema<CommunityMessageDocument>(
  {
    communityId: { type: Schema.Types.ObjectId, ref: "Community", required: true },
    authorId: { type: String, required: true, trim: true, maxlength: 128 },
    authorName: { type: String, required: true, trim: true, maxlength: 100 },
    body: { type: String, required: true, trim: true, maxlength: 500 },
    clientMessageId: { type: String, trim: true, minlength: 1, maxlength: 128 },
  },
  { timestamps: true, versionKey: false },
);

communityMessageSchema.index({ communityId: 1, createdAt: 1, _id: 1 });
communityMessageSchema.index(
  { communityId: 1, authorId: 1, clientMessageId: 1 },
  { unique: true, partialFilterExpression: { clientMessageId: { $type: "string" } } },
);

export const CommunityMessage = model<CommunityMessageDocument>(
  "CommunityMessage",
  communityMessageSchema,
);
