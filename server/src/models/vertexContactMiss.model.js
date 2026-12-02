import mongoose from "mongoose";

// Profiles whose DataVertex contact lookup found neither an email nor a phone
// number, keyed by LinkedIn URL (or "id:<DataVertex id>" for profiles without
// one). Sourcing skips them instead of asking again on every run; entries
// expire after 30 days so a profile is re-checked once its data may have changed.
const VertexContactMissSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true },
    checkedAt: { type: Date, default: Date.now },
});

VertexContactMissSchema.index({ checkedAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

const VertexContactMiss = mongoose.model("VertexContactMiss", VertexContactMissSchema);
export default VertexContactMiss;
