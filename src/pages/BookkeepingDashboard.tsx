import { useState } from "react";
import { useNavigate } from "react-router-dom";
import Layout from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Upload } from "lucide-react";
import ImportTransactionsDialog from "@/components/bank-transactions/ImportTransactionsDialog";
import BookkeepingTab from "@/components/bookkeeping/BookkeepingTab";

const BookkeepingDashboard = () => {
  const navigate = useNavigate();
  const [showImportDialog, setShowImportDialog] = useState(false);

  return (
    <Layout>
      <div className="space-y-6">
        {/* Page Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">Bookkeeping</h1>
            <p className="text-muted-foreground mt-1">Manage books, reconciliations and monthly close for all clients</p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setShowImportDialog(true)}>
              <Upload className="h-4 w-4 mr-2" />
              Documents
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={() => navigate("/bank-transactions")}>
              + New Transaction
            </Button>
          </div>
        </div>

        <BookkeepingTab />
      </div>

      <ImportTransactionsDialog open={showImportDialog} onOpenChange={setShowImportDialog} onSuccess={() => {}} />
    </Layout>
  );
};

export default BookkeepingDashboard;
