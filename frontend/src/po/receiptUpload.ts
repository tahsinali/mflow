import { uploadPhoto } from '../photos/uploadPhoto'

// Upload a goods-receipt photo (challan / delivery note captured on the floor) to Firebase Storage
// under receipts/{orgId}/{uid}/{ts}-{name} and return the download URL. The backend stores only the
// URL string on the PO's receipts[].
export const uploadReceiptPhoto = (file: File, orgId: string) => uploadPhoto(file, orgId, 'receipts')
